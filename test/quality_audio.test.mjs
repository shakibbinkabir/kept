import test from "node:test";
import assert from "node:assert/strict";
import { bestDash, bestDashFallback, inspectMp4Tracks, selectAndFetchBestVideo } from "../src/mp4mux.js";

const box = (type, ...parts) => {
  const body = parts.flatMap((p) => [...p]);
  const size = 8 + body.length;
  return Uint8Array.from([
    size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255,
    ...[...type].map((c) => c.charCodeAt(0)),
    ...body,
  ]);
};
const n32 = (v) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const zeros = (n) => new Array(n).fill(0);
const full = (type, version, flags, ...rest) =>
  box(type, [version, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255], ...rest);

function makeHdlr(handlerType) {
  return full("hdlr", 0, 0, zeros(4), [...handlerType].map((c) => c.charCodeAt(0)), zeros(12));
}

function makeTrak(id, handlerType, timescale = 90000) {
  const tkhd = full("tkhd", 0, 0, zeros(8), n32(id), zeros(68));
  const mdhd = full("mdhd", 0, 0, zeros(8), n32(timescale), zeros(8));
  return box("trak", tkhd, box("mdia", mdhd, makeHdlr(handlerType)));
}

function makeFragmentedTrack(handlerType, timescale, times, marker) {
  const mvhd = full("mvhd", 0, 0, zeros(96), n32(2));
  const trak = makeTrak(1, handlerType, timescale);
  const trex = full("trex", 0, 0, n32(1), zeros(16));
  const moov = box("moov", mvhd, trak, box("mvex", trex));
  const frags = times.flatMap((t, i) => [
    box("moof", full("mfhd", 0, 0, n32(i + 1)), box("traf", full("tfhd", 0, 0x020000, n32(1)), full("tfdt", 0, 0, n32(t * timescale)))),
    box("mdat", [marker, i]),
  ]);
  return Uint8Array.from([box("ftyp", [...Buffer.from("iso6")]), moov, ...frags].flatMap((p) => [...p]));
}

function makeProgressiveMp4({ hasVideo = true, hasAudio = true } = {}) {
  const mvhd = full("mvhd", 0, 0, zeros(96), n32(3));
  const traks = [];
  if (hasVideo) traks.push(makeTrak(1, "vide", 90000));
  if (hasAudio) traks.push(makeTrak(2, "soun", 44100));
  const moov = box("moov", mvhd, ...traks);
  const mdat = box("mdat", [1, 2, 3, 4]);
  return Uint8Array.from([box("ftyp", [...Buffer.from("isom")]), moov, mdat].flatMap((p) => [...p]));
}

const MANIFEST_720 = `<MPD><Period>
  <AdaptationSet><Representation id="v720" mimeType="video/mp4" bandwidth="800" width="720" height="1280"><BaseURL>https://cdn/dash_v720.mp4</BaseURL></Representation></AdaptationSet>
  <AdaptationSet><Representation id="a1" mimeType="audio/mp4" bandwidth="64"><BaseURL>https://cdn/dash_a.mp4</BaseURL></Representation></AdaptationSet>
</Period></MPD>`;

test("1. Equal resolution (1280 === 1280) selects DASH video+audio pair", async () => {
  const dash = bestDash(MANIFEST_720, 1280);
  assert.deepEqual(dash, { video: "https://cdn/dash_v720.mp4", audio: "https://cdn/dash_a.mp4", height: 1280 });

  const vFrag = makeFragmentedTrack("vide", 90000, [0, 1], 0x56);
  const aFrag = makeFragmentedTrack("soun", 44100, [0, 1], 0x41);
  const out = await selectAndFetchBestVideo(
    { url: "https://cdn/prog_muted.mp4", progressiveCandidates: [{ url: "https://cdn/prog_muted.mp4", height: 1280 }], dash, requireAudio: true },
    async (u) => (u.includes("dash_v720") ? vFrag : aFrag)
  );
  const info = inspectMp4Tracks(out);
  assert.equal(info.valid, true);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
});

test("2. DASH unavailable + progressive with audio succeeds", async () => {
  const progOk = makeProgressiveMp4({ hasVideo: true, hasAudio: true });
  const out = await selectAndFetchBestVideo(
    { url: "https://cdn/prog_ok.mp4", progressiveCandidates: [{ url: "https://cdn/prog_ok.mp4", height: 1280 }], dash: null, requireAudio: true },
    async () => progOk
  );
  const info = inspectMp4Tracks(out);
  assert.equal(info.valid, true);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
});

test("3. DASH unavailable + video-only progressive rejects silent file", async () => {
  const progMuted = makeProgressiveMp4({ hasVideo: true, hasAudio: false });
  await assert.rejects(
    () => selectAndFetchBestVideo(
      { url: "https://cdn/prog_muted.mp4", progressiveCandidates: [{ url: "https://cdn/prog_muted.mp4", height: 1280 }], dash: null, requireAudio: true },
      async () => progMuted
    ),
    /missing audio track/
  );
});

test("4. Audio download failure falls back only to audio-verified progressive, else throws", async () => {
  const dash = bestDash(MANIFEST_720, 1280);
  const vFrag = makeFragmentedTrack("vide", 90000, [0, 1], 0x56);
  const progMuted = makeProgressiveMp4({ hasVideo: true, hasAudio: false });

  await assert.rejects(
    () => selectAndFetchBestVideo(
      { url: "https://cdn/prog_muted.mp4", progressiveCandidates: [{ url: "https://cdn/prog_muted.mp4", height: 1280 }], dash, requireAudio: true },
      async (u) => {
        if (u.includes("dash_a")) throw new Error("Network 503 on audio");
        if (u.includes("dash_v")) return vFrag;
        return progMuted;
      }
    ),
    /Incomplete or unverified video/
  );
});

test("5. Interrupted/truncated and corrupt MP4 files are rejected", async () => {
  const validProg = makeProgressiveMp4({ hasVideo: true, hasAudio: true });
  const truncated = validProg.slice(0, validProg.length - 5);
  const corrupt = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]);

  assert.equal(inspectMp4Tracks(truncated).valid, false);
  assert.equal(inspectMp4Tracks(corrupt).valid, false);

  await assert.rejects(
    () => selectAndFetchBestVideo(
      { url: "https://cdn/truncated.mp4", progressiveCandidates: [{ url: "https://cdn/truncated.mp4", height: 1280 }], dash: null, requireAudio: true },
      async () => truncated
    ),
    /invalid\/corrupt/
  );
});

test("6. Higher-res video-only progressive falls back to bestDashFallback with audio", async () => {
  const progMuted = makeProgressiveMp4({ hasVideo: true, hasAudio: false });
  const vFrag = makeFragmentedTrack("vide", 90000, [0, 1], 0x56);
  const aFrag = makeFragmentedTrack("soun", 44100, [0, 1], 0x41);
  const dashFallback = bestDashFallback(MANIFEST_720);

  const out = await selectAndFetchBestVideo(
    { url: "https://cdn/prog_muted.mp4", progressiveCandidates: [{ url: "https://cdn/prog_muted.mp4", height: 1920 }], dash: null, dashFallback, requireAudio: true },
    async (u) => (u.includes("prog_muted") ? progMuted : u.includes("dash_v") ? vFrag : aFrag)
  );
  const info = inspectMp4Tracks(out);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
});
