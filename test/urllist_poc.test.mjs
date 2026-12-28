import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseUrlShortcode, parseUrlListInput, resolveUrlList } from "../src/urllist.js";
import { extractMedia, shortcodeToMediaId } from "../src/igapi.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const KEPT_ROOT = resolve(__dirname, "..");
const MANIFEST_PATH = resolve(KEPT_ROOT, "../../Instagram_Archive/Reports/poc_10_unassigned_manifest.json");

test("parseUrlShortcode handles reel, post, tv URLs and rejects invalid URLs", () => {
  assert.equal(parseUrlShortcode("https://www.instagram.com/reel/Dfnc7pnh7yx/"), "Dfnc7pnh7yx");
  assert.equal(parseUrlShortcode("https://www.instagram.com/p/C_abc123-/?igsh=xyz"), "C_abc123-");
  assert.equal(parseUrlShortcode("https://instagram.com/reels/Dc4ud1YMHjP"), "Dc4ud1YMHjP");
  assert.equal(parseUrlShortcode("https://www.instagram.com/tv/DcgZhLyiZ3o/"), "DcgZhLyiZ3o");
  assert.equal(parseUrlShortcode("https://www.instagram.com/someuser/"), "");
  assert.equal(parseUrlShortcode("not-a-url"), "");
});

test("parseUrlListInput deduplicates shortcodes, preserves order, and isolates invalid lines", () => {
  const raw = [
    "https://www.instagram.com/reel/Dfnc7pnh7yx/",
    "https://www.instagram.com/reel/Dfnc7pnh7yx/?utm_source=ig_web_copy_link",
    "https://example.com/not-ig",
    "https://www.instagram.com/p/Dc4ud1YMHjP/",
  ].join("\n");

  const { entries, invalid } = parseUrlListInput(raw);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map((e) => e.shortcode), ["Dfnc7pnh7yx", "Dc4ud1YMHjP"]);
  assert.equal(invalid.length, 1);
  assert.equal(invalid[0].url, "https://example.com/not-ig");
});

test("parseUrlListInput parses JSON manifest preserving account separation and archive_id", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const { entries, invalid } = parseUrlListInput(JSON.stringify(manifest));
  assert.equal(invalid.length, 0);
  assert.equal(entries.length, 10);

  const a1 = entries.filter((e) => e.account === "Account_1");
  const a2 = entries.filter((e) => e.account === "Account_2");
  assert.equal(a1.length, 8);
  assert.equal(a2.length, 2);
  assert.ok(entries.every((e) => e.archive_id && e.shortcode && e.url));
});

test("resolveUrlList resolves reels, images, carousels and preserves audio metadata", async () => {
  const { entries } = parseUrlListInput([
    "https://www.instagram.com/reel/Dfnc7pnh7yx/",
    "https://www.instagram.com/p/ImgPost0001/",
    "https://www.instagram.com/p/Carousel001/",
  ].join("\n"));

  const fakeItems = {
    Dfnc7pnh7yx: {
      code: "Dfnc7pnh7yx",
      media_type: 2,
      taken_at: 1740000000,
      user: { username: "creator_reel" },
      caption: { text: "Reel caption" },
      has_audio: true,
      video_versions: [{ url: "https://cdn.example/v720.mp4", width: 720, height: 1280 }],
      video_dash_manifest: `<MPD>
        <Period>
          <AdaptationSet contentType="video" mimeType="video/mp4">
            <Representation id="v1080" mimeType="video/mp4" bandwidth="2500000" width="1080" height="1920" codecs="vp09.00.41.08"><BaseURL>https://cdn.example/v1080.mp4</BaseURL></Representation>
          </AdaptationSet>
          <AdaptationSet contentType="audio" mimeType="audio/mp4">
            <Representation id="a1" mimeType="audio/mp4" bandwidth="128000" codecs="mp4a.40.2"><BaseURL>https://cdn.example/a1.mp4</BaseURL></Representation>
          </AdaptationSet>
        </Period>
      </MPD>`,
    },
    ImgPost0001: {
      code: "ImgPost0001",
      media_type: 1,
      taken_at: 1740000100,
      user: { username: "creator_img" },
      caption: { text: "Image caption" },
      image_versions2: { candidates: [{ url: "https://cdn.example/img1.jpg", width: 1080, height: 1350 }] },
    },
    Carousel001: {
      code: "Carousel001",
      media_type: 8,
      taken_at: 1740000200,
      user: { username: "creator_car" },
      caption: { text: "Carousel caption" },
      carousel_media: [
        { media_type: 1, image_versions2: { candidates: [{ url: "https://cdn.example/c1.jpg", width: 1080, height: 1080 }] } },
        {
          media_type: 2,
          has_audio: true,
          video_versions: [{ url: "https://cdn.example/c2.mp4", width: 1080, height: 1920 }],
          image_versions2: { candidates: [{ url: "https://cdn.example/c2_thumb.jpg", width: 1080, height: 1920 }] },
        },
      ],
    },
  };

  const byId = Object.fromEntries(
    Object.entries(fakeItems).map(([sc, item]) => [shortcodeToMediaId(sc), item])
  );

  const { resolved, failures } = await resolveUrlList(entries, {
    cache: new Map(),
    shortcodeToIdFn: shortcodeToMediaId,
    getMediaInfoFn: async (mediaId) => byId[mediaId],
    extractFn: extractMedia,
  });

  assert.equal(failures.length, 0);
  assert.equal(resolved.length, 3);
  assert.equal(resolved[0].ex.kind, "video");
  assert.equal(resolved[0].ex.media[0].hasAudio, true);
  assert.ok(resolved[0].ex.media[0].dash);
  assert.equal(resolved[1].ex.kind, "image");
  assert.equal(resolved[2].ex.kind, "carousel");
  assert.equal(resolved[2].ex.media.filter((m) => !m.isThumb).length, 2);
});

test("resolveUrlList rejects mismatched shortcode and isolates per-URL failures", async () => {
  const { entries } = parseUrlListInput([
    "https://www.instagram.com/reel/Dfnc7pnh7yx/",
    "https://www.instagram.com/reel/Dc4ud1YMHjP/",
    "https://www.instagram.com/reel/DIJROVquYWV/",
  ].join("\n"));

  const { resolved, failures } = await resolveUrlList(entries, {
    cache: new Map(),
    shortcodeToIdFn: shortcodeToMediaId,
    getMediaInfoFn: async (mediaId) => {
      if (mediaId === shortcodeToMediaId("Dfnc7pnh7yx")) {
        // Mismatched shortcode returned by API
        return { code: "WRONG_CODE", media_type: 2, video_versions: [{ url: "https://cdn.example/wrong.mp4", width: 720, height: 1280 }] };
      }
      if (mediaId === shortcodeToMediaId("Dc4ud1YMHjP")) {
        const err = new Error("Not found");
        err.status = 404;
        throw err;
      }
      return {
        code: "DIJROVquYWV",
        media_type: 2,
        has_audio: true,
        video_versions: [{ url: "https://cdn.example/ok.mp4", width: 1080, height: 1920 }],
      };
    },
    extractFn: extractMedia,
  });

  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].ex.shortcode, "DIJROVquYWV");
  assert.equal(failures.length, 2);
  assert.match(failures[0].error, /Shortcode mismatch/);
  assert.equal(failures[1].status, "unavailable");
});

test("offscreen, background, and popup wire urlList PoC without breaking saved mode", () => {
  const offscreen = readFileSync(resolve(KEPT_ROOT, "offscreen.js"), "utf8");
  const background = readFileSync(resolve(KEPT_ROOT, "background.js"), "utf8");
  const popupHtml = readFileSync(resolve(KEPT_ROOT, "popup.html"), "utf8");
  const popupJs = readFileSync(resolve(KEPT_ROOT, "popup.js"), "utf8");

  assert.match(offscreen, /async function exportUrlList\(job\)/);
  assert.match(offscreen, /if \(mode === "urlList"\)/);
  assert.match(offscreen, /progressiveCandidates: m\.progressiveCandidates/);
  assert.match(offscreen, /if \(mode === "saved"\)/);
  assert.match(background, /"urlList"/);
  assert.match(popupHtml, /value="urlList"/);
  assert.match(popupHtml, /id="urlListInput"/);
  assert.match(popupJs, /mode === "urlList"/);
});
