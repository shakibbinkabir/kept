import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseUrlListInput, resolveUrlList, sharedDiscoveryCache } from "../src/urllist.js";
import { extractMedia, shortcodeToMediaId } from "../src/igapi.js";
import {
  bestDash,
  bestDashDetailed,
  bestDashFallback,
  inspectMp4Tracks,
  muxDash,
  parseDashReps,
  rankVideoRenditions,
  selectAndFetchBestVideo,
} from "../src/mp4mux.js";
import { JobStore, computeUrlListKey, createMemoryStorage } from "../src/jobstore.js";
import { createZip, createZipParts } from "../src/zip.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const KEPT_ROOT = resolve(__dirname, "..");
const MANIFEST_PATH = resolve(KEPT_ROOT, "../../Instagram_Archive/Reports/poc_10_unassigned_manifest.json");

function u32be(n) {
  return Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
}
function box(type, ...parts) {
  const bodyLen = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(8 + bodyLen);
  out.set(u32be(out.length), 0);
  out.set(new TextEncoder().encode(type), 4);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function makeMp4({ width = 1080, height = 1920, hasAudio = true, videoCodec = "vp09", audioCodec = "mp4a" } = {}) {
  const ftyp = box("ftyp", new TextEncoder().encode("isom\x00\x00\x02\x00isom"));
  const mvhd = box("mvhd", new Uint8Array(100));
  const vTkhdBody = new Uint8Array(84);
  vTkhdBody[12 + 3] = 1; // trackId = 1
  // width/height at offset 84/88 from tkhd start => 76/80 from body start
  vTkhdBody[76] = (width >>> 8) & 255;
  vTkhdBody[77] = width & 255;
  vTkhdBody[80] = (height >>> 8) & 255;
  vTkhdBody[81] = height & 255;
  const vTkhd = box("tkhd", vTkhdBody);
  const vMdhd = box("mdhd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x03, 0xe8, 0, 0, 0x27, 0x10]));
  const vHdlr = box("hdlr", new TextEncoder().encode("\x00\x00\x00\x00\x00\x00\x00\x00vide\x00\x00\x00\x00"));
  const vStsd = box("stsd", new TextEncoder().encode(`\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00\x10${videoCodec}`));
  const vTrak = box("trak", vTkhd, box("mdia", vMdhd, vHdlr, box("minf", box("stbl", vStsd))));

  const traks = [vTrak];
  if (hasAudio) {
    const aTkhdBody = new Uint8Array(84);
    aTkhdBody[15] = 2;
    const aTkhd = box("tkhd", aTkhdBody);
    const aMdhd = box("mdhd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x03, 0xe8, 0, 0, 0x27, 0x10]));
    const aHdlr = box("hdlr", new TextEncoder().encode("\x00\x00\x00\x00\x00\x00\x00\x00soun\x00\x00\x00\x00"));
    const aStsd = box("stsd", new TextEncoder().encode(`\x00\x00\x00\x00\x00\x00\x00\x01\x00\x00\x00\x10${audioCodec}`));
    traks.push(box("trak", aTkhd, box("mdia", aMdhd, aHdlr, box("minf", box("stbl", aStsd)))));
  }
  const moov = box("moov", mvhd, ...traks);
  const mdat = box("mdat", new Uint8Array(64));
  const out = new Uint8Array(ftyp.length + moov.length + mdat.length);
  out.set(ftyp, 0);
  out.set(moov, ftyp.length);
  out.set(mdat, ftyp.length + moov.length);
  return out;
}

test("1. Concurrent URL resolution (2, 3, 5) preserves order and speeds up over sequential", async () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const { entries } = parseUrlListInput(JSON.stringify(manifest));

  const runWith = async (concurrency) => {
    let inFlight = 0;
    let peak = 0;
    const t0 = performance.now();
    const res = await resolveUrlList(entries, {
      concurrency,
      shortcodeToIdFn: shortcodeToMediaId,
      getMediaInfoFn: async (mediaId) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        const entry = entries.find((e) => shortcodeToMediaId(e.shortcode) === mediaId);
        return {
          code: entry.shortcode,
          media_type: 2,
          has_audio: true,
          video_versions: [{ url: `https://cdn.example/${entry.shortcode}.mp4`, width: 1080, height: 1920 }],
        };
      },
      extractFn: extractMedia,
    });
    return { elapsed: performance.now() - t0, peak, res };
  };

  const seq = await runWith(1);
  const c2 = await runWith(2);
  const c3 = await runWith(3);
  const c5 = await runWith(5);

  assert.equal(seq.res.resolved.length, 10);
  assert.equal(c3.res.resolved.length, 10);
  assert.deepEqual(
    c3.res.resolved.map((r) => r.entry.shortcode),
    entries.map((e) => e.shortcode)
  );
  assert.ok(c2.peak <= 2);
  assert.ok(c3.peak <= 3);
  assert.ok(c5.peak <= 5);
  assert.ok(c3.elapsed < seq.elapsed * 0.75, `Expected c3 (${c3.elapsed}ms) < 75% of seq (${seq.elapsed}ms)`);
});

test("2. Job cache reuses metadata within same account and isolates Account_1 vs Account_2", async () => {
  const cache = new Map();
  let calls = 0;
  const entries = [
    { url: "https://www.instagram.com/reel/Dfnc7pnh7yx/", shortcode: "Dfnc7pnh7yx", account: "Account_1", archive_id: "IG-A1-R-007082" },
    { url: "https://www.instagram.com/reel/Dfnc7pnh7yx/", shortcode: "Dfnc7pnh7yx", account: "Account_1", archive_id: "IG-A1-R-007082" },
    { url: "https://www.instagram.com/reel/Dfnc7pnh7yx/", shortcode: "Dfnc7pnh7yx", account: "Account_2", archive_id: "IG-A2-R-000001" },
  ];

  const { resolved, counters } = await resolveUrlList(entries, {
    concurrency: 1,
    cache,
    shortcodeToIdFn: shortcodeToMediaId,
    getMediaInfoFn: async () => {
      calls++;
      return {
        code: "Dfnc7pnh7yx",
        media_type: 2,
        video_versions: [{ url: "https://cdn.example/v.mp4", width: 1080, height: 1920 }],
      };
    },
    extractFn: extractMedia,
  });

  assert.equal(resolved.length, 3);
  assert.equal(calls, 2); // 1 for Account_1, 1 cache hit for Account_1, 1 for Account_2
  assert.equal(counters.cacheHits, 1);
  assert.equal(counters.networkRequests, 2);
});

test("3. Rendition ranking prefers highest resolution, frame rate, and raw bitrate (never lower-bitrate codec bias)", () => {
  const ranked = rankVideoRenditions([
    { url: "https://cdn/720_h264.mp4", width: 720, height: 1280, bandwidth: 2000000, codecs: "avc1.64001f", fps: 30 },
    { url: "https://cdn/1080_h264.mp4", width: 1080, height: 1920, bandwidth: 2200000, codecs: "avc1.640028", fps: 30 },
    { url: "https://cdn/1080_vp9.mp4", width: 1080, height: 1920, bandwidth: 1900000, codecs: "vp09.00.41.08", fps: 30 },
    { url: "https://cdn/1080_60fps.mp4", width: 1080, height: 1920, bandwidth: 2100000, codecs: "avc1.640028", fps: 60 },
    { url: "https://cdn/1080_broken_low.mp4", width: 1080, height: 1920, bandwidth: 80000, codecs: "avc1.640028", fps: 30 },
  ]);
  // 1080p 60fps wins first, then 1080p 30fps highest bitrate (2.2M H264 beats 1.9M VP9), then 720p, then broken 80kbps
  assert.equal(ranked[0].url, "https://cdn/1080_60fps.mp4");
  assert.equal(ranked[1].url, "https://cdn/1080_h264.mp4");
  assert.equal(ranked[2].url, "https://cdn/1080_vp9.mp4");
  assert.equal(ranked[ranked.length - 1].url, "https://cdn/1080_broken_low.mp4");
});

test("4. parseDashReps inherits AdaptationSet mimeType/codecs/frameRate and bestDash selects best pair", () => {
  const mpd = `<MPD><Period>
    <AdaptationSet mimeType="video/mp4" frameRate="30/1">
      <Representation id="v1" width="720" height="1280" bandwidth="1200000" codecs="avc1.64001f"><BaseURL>https://cdn/720.mp4</BaseURL></Representation>
      <Representation id="v2" width="1080" height="1920" bandwidth="2100000" codecs="vp09.00.41.08"><BaseURL>https://cdn/1080.mp4</BaseURL></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>https://cdn/a128.mp4</BaseURL></Representation>
    </AdaptationSet>
  </Period></MPD>`;
  const reps = parseDashReps(mpd);
  assert.equal(reps.length, 3);
  assert.equal(reps[1].fps, 30);
  const dash = bestDashDetailed(mpd, 720);
  assert.equal(dash.height, 1920);
  assert.equal(dash.codecs, "vp09.00.41.08");
  assert.equal(dash.fps, 30);
  assert.equal(dash.audio, "https://cdn/a128.mp4");
});

test("5. inspectMp4Tracks extracts resolution, codecs, duration, avSyncDeltaSec, and rejects missing audio", () => {
  const good = makeMp4({ width: 1080, height: 1920, hasAudio: true, videoCodec: "vp09", audioCodec: "mp4a" });
  const info = inspectMp4Tracks(good);
  assert.equal(info.valid, true);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.equal(info.width, 1080);
  assert.equal(info.height, 1920);
  assert.equal(info.videoCodec, "vp09");
  assert.equal(info.audioCodec, "mp4a");
  assert.equal(info.durationSec, 10);
  assert.equal(info.avSyncDeltaSec, 0);

  const silent = makeMp4({ width: 1080, height: 1920, hasAudio: false });
  const silentInfo = inspectMp4Tracks(silent);
  assert.equal(silentInfo.valid, true);
  assert.equal(silentInfo.hasAudio, false);
});

test("6. selectAndFetchBestVideo refuses silent quality downgrade when strictQuality=true, allows safe equal-res fallback", async () => {
  const prog720 = makeMp4({ width: 720, height: 1280, hasAudio: true });
  const prog1080 = makeMp4({ width: 1080, height: 1920, hasAudio: true });

  // Strict quality rejects falling back from failed 1080p DASH to 720p progressive
  await assert.rejects(
    () =>
      selectAndFetchBestVideo(
        {
          strictQuality: true,
          dash: { video: "https://cdn/1080v.mp4", audio: "https://cdn/1080a.mp4", height: 1920 },
          progressiveCandidates: [{ url: "https://cdn/720p.mp4", height: 1280, width: 720 }],
          requireAudio: true,
        },
        async (url) => {
          if (url.includes("1080")) throw new Error("media 503");
          return prog720;
        }
      ),
    /Refused silent downgrade/
  );

  // Safe equal-resolution fallback (1080p DASH fails -> 1080p progressive with audio succeeds)
  const recovered = await selectAndFetchBestVideo(
    {
      strictQuality: true,
      dash: { video: "https://cdn/1080v.mp4", audio: "https://cdn/1080a.mp4", height: 1920 },
      progressiveCandidates: [{ url: "https://cdn/1080p.mp4", height: 1920, width: 1080 }],
      requireAudio: true,
    },
    async (url) => {
      if (url.includes("1080v")) throw new Error("media 503");
      return prog1080;
    }
  );
  assert.equal(inspectMp4Tracks(recovered).height, 1920);
});

test("7. JobStore persists completed posts and retry history across simulated restart", async () => {
  const rawStorage = {};
  const storage = createMemoryStorage(rawStorage);
  const key = computeUrlListKey([{ account: "Account_1", shortcode: "Dfnc7pnh7yx" }, { account: "Account_2", shortcode: "Dc3p3WBRqhe" }]);

  const store1 = new JobStore(key, storage);
  await store1.load();
  await store1.markCompleted(
    { shortcode: "Dfnc7pnh7yx", account: "Account_1", archive_id: "IG-A1-R-007082", url: "https://www.instagram.com/reel/Dfnc7pnh7yx/" },
    { sha256: "abc123", fileSize: 1024, verification: { valid: true }, files: ["01.mp4"] }
  );
  await store1.markFailed(
    { shortcode: "Dc3p3WBRqhe", account: "Account_2", archive_id: "IG-A2-R-001968", url: "https://www.instagram.com/reel/Dc3p3WBRqhe/" },
    { status: "failed", error: "media 429" }
  );

  // Simulate Chrome closing and reopening with a fresh JobStore instance
  const store2 = new JobStore(key, storage);
  await store2.load();
  assert.equal(store2.isCompleted("Dfnc7pnh7yx"), true);
  assert.equal(store2.isCompleted("Dc3p3WBRqhe"), false);
  assert.equal(store2.state.posts["Dc3p3WBRqhe"].retryCount, 1);
  assert.equal(store2.state.posts["Dc3p3WBRqhe"].retryHistory[0].error, "media 429");
});

test("8. ZIP writer uses STORE method (0) and preserves top-level folder and index.json", () => {
  const mp4 = makeMp4();
  const idx = new TextEncoder().encode(JSON.stringify({ type: "url_list", count: 1 }));
  const zip = createZip([
    { path: "instagram_url_list_test/001_Dfnc7pnh7yx/01.mp4", bytes: mp4 },
    { path: "instagram_url_list_test/index.json", bytes: idx },
  ]);
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(dv.getUint32(0, true), 0x04034b50); // Local file header signature
  assert.equal(dv.getUint16(8, true), 0); // Method 0 = STORE (no re-compression)
  assert.equal(dv.getUint32(18, true), mp4.length); // Compressed size == uncompressed size

  // Verify createZipParts produces byte-identical output to createZip
  const { parts, totalSize } = createZipParts([
    { path: "instagram_url_list_test/001_Dfnc7pnh7yx/01.mp4", bytes: mp4 },
    { path: "instagram_url_list_test/index.json", bytes: idx },
  ]);
  assert.equal(totalSize, zip.length);
  const joined = new Uint8Array(totalSize);
  let pos = 0;
  for (const p of parts) {
    joined.set(p, pos);
    pos += p.length;
  }
  assert.deepEqual(joined, zip);
});

test("9. JobStore batched persist=false updates multiple posts with a single save()", async () => {
  let setCalls = 0;
  const rawStorage = {};
  const storage = {
    async get(k) { return { [k]: rawStorage[k] }; },
    async set(obj) { setCalls++; Object.assign(rawStorage, obj); },
  };
  const store = new JobStore("urllist:job:batch", storage);
  await store.load();
  await store.markCompleted({ shortcode: "A1" }, { sha256: "s1", fileSize: 10 }, { persist: false });
  await store.markCompleted({ shortcode: "A2" }, { sha256: "s2", fileSize: 20 }, { persist: false });
  await store.markFailed({ shortcode: "A3" }, { status: "failed", error: "429" }, { persist: false });
  assert.equal(setCalls, 0);
  await store.save();
  assert.equal(setCalls, 1);

  const reloaded = new JobStore("urllist:job:batch", storage);
  await reloaded.load();
  assert.equal(reloaded.isCompleted("A1"), true);
  assert.equal(reloaded.isCompleted("A2"), true);
  assert.equal(reloaded.state.posts["A3"].retryCount, 1);
});

test("10. offscreen.js defaults urlList downloadConcurrency to 5 and prioritises primary media before thumbnails", () => {
  const offscreen = readFileSync(resolve(KEPT_ROOT, "offscreen.js"), "utf8");
  assert.match(offscreen, /Number\(job\.options\?\.downloadConcurrency\)\s*\|\|\s*5/);
  assert.match(offscreen, /const queue = \[\.\.\.primaryQueue, \.\.\.thumbQueue, \.\.\.captionQueue\]/);
  assert.match(offscreen, /createZipParts\(entries\)\.parts/);
});

test("11. AdaptationSet width/height inheritance and extractMedia preserve full DASH selection metadata", () => {
  const mpd = `<MPD><Period>
    <AdaptationSet mimeType="video/mp4" width="1080" height="1920" frameRate="30/1">
      <Representation id="v1" bandwidth="3400000" codecs="avc1.64002a"><BaseURL>https://cdn/1080_hi.mp4</BaseURL></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>https://cdn/a128.mp4</BaseURL></Representation>
    </AdaptationSet>
  </Period></MPD>`;
  const reps = parseDashReps(mpd);
  assert.equal(reps[0].width, 1080);
  assert.equal(reps[0].height, 1920);
  const ex = extractMedia({
    code: "Dfnc7pnh7yx",
    media_type: 2,
    has_audio: true,
    video_versions: [{ url: "https://cdn/720p.mp4", width: 720, height: 1280 }],
    video_dash_manifest: mpd,
  });
  assert.equal(ex.media[0].dash.height, 1920);
  assert.equal(ex.media[0].dash.bandwidth, 3400000);
  assert.equal(ex.media[0].dash.codecs, "avc1.64002a");
  assert.equal(ex.media[0].dash.audioBandwidth, 128000);
  assert.match(ex.media[0].dash.selectionReason, /1080x1920/);
});

test("12. Dfnc7pnh7yx scenario: 6.34 Mbps H.264 beats 3.05 Mbps VP9 even if H.264 omits fps, and progressive higher bitrate is not overwritten by lower-bitrate DASH", () => {
  const ranked = rankVideoRenditions([
    { url: "https://cdn/vp9_3050.mp4", width: 1440, height: 2560, bandwidth: 3050000, codecs: "vp09.00.41.08", fps: 60 },
    { url: "https://cdn/h264_6340.mp4", width: 1440, height: 2560, bandwidth: 6340000, codecs: "avc1.640032", fps: 0 },
  ]);
  assert.equal(ranked[0].url, "https://cdn/h264_6340.mp4");

  const mpdLowerDash = `<MPD><Period>
    <AdaptationSet mimeType="video/mp4" width="1440" height="2560" frameRate="60/1">
      <Representation id="v1" bandwidth="3050000" codecs="vp09.00.41.08"><BaseURL>https://cdn/dash_vp9.mp4</BaseURL></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>https://cdn/a128.mp4</BaseURL></Representation>
    </AdaptationSet>
  </Period></MPD>`;
  // Progressive 1440x2560 @ 6.34 Mbps should NOT be replaced by 3.05 Mbps DASH at same height
  assert.equal(bestDashDetailed(mpdLowerDash, 2560, 6340000), null);
});

test("13. Cold-cache vs warm-cache resolveUrlList records telemetry and eliminates repeat network calls", async () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const { entries } = parseUrlListInput(JSON.stringify(manifest));
  const cache = new Map();
  let calls = 0;

  const opts = {
    concurrency: 3,
    cache,
    shortcodeToIdFn: shortcodeToMediaId,
    getMediaInfoFn: async (id) => {
      calls++;
      const e = entries.find((x) => shortcodeToMediaId(x.shortcode) === id);
      return { code: e.shortcode, media_type: 2, has_audio: true, video_versions: [{ url: `https://cdn/${e.shortcode}.mp4`, width: 1080, height: 1920 }] };
    },
    extractFn: extractMedia,
  };

  const cold = await resolveUrlList(entries, opts);
  assert.equal(cold.counters.networkRequests, 10);
  assert.equal(cold.counters.cacheHits, 0);
  assert.equal(cold.telemetry.length, 10);

  const warm = await resolveUrlList(entries, opts);
  assert.equal(warm.counters.networkRequests, 0);
  assert.equal(warm.counters.cacheHits, 10);
  assert.equal(calls, 10);
  assert.ok(sharedDiscoveryCache instanceof Map);
});
