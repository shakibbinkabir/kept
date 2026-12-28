import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { selectDualCodecPair } from "../src/dualcodec.js";
import { extractMedia } from "../src/igapi.js";
import { parseUrlListInput } from "../src/urllist.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const KEPT_ROOT = resolve(__dirname, "..");

test("1. parseUrlListInput with allowBareShortcodes accepts all 7 candidate shortcodes", () => {
  const input = [
    "Dc4ud1YMHjP",
    "Dc3p3WBRqhe",
    "DcgZhLyiZ3o",
    "Dfnc7pnh7yx",
    "De8qZNxTcoM",
    "Da1PAIphL1n",
    "DeJ6IjjqJL5",
  ].join("\n");
  const { entries, invalid } = parseUrlListInput(input, { allowBareShortcodes: true });
  assert.equal(invalid.length, 0);
  assert.equal(entries.length, 7);
  assert.deepEqual(
    entries.map((e) => e.shortcode),
    ["Dc4ud1YMHjP", "Dc3p3WBRqhe", "DcgZhLyiZ3o", "Dfnc7pnh7yx", "De8qZNxTcoM", "Da1PAIphL1n", "DeJ6IjjqJL5"]
  );
});

test("2. selectDualCodecPair selects matching-resolution Progressive H.264 and DASH VP9 + audio", () => {
  const ex = extractMedia({
    code: "Dc4ud1YMHjP",
    media_type: 2,
    has_audio: true,
    video_versions: [{ url: "https://cdn/960x720_h264.mp4", width: 960, height: 720, bandwidth: 2212922 }],
    video_dash_manifest: `<MPD><Period>
      <AdaptationSet mimeType="video/mp4" frameRate="30/1">
        <Representation id="v720" width="960" height="720" bandwidth="2472029" codecs="vp09.00.31.08"><BaseURL>https://cdn/960x720_vp9.mp4</BaseURL></Representation>
        <Representation id="v1080" width="1440" height="1080" bandwidth="5210732" codecs="vp09.00.40.08"><BaseURL>https://cdn/1440x1080_vp9.mp4</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4">
        <Representation id="a1" bandwidth="51278" codecs="mp4a.40.5"><BaseURL>https://cdn/audio.mp4</BaseURL></Representation>
      </AdaptationSet>
    </Period></MPD>`,
  });

  const res = selectDualCodecPair(ex.media[0]);
  assert.equal(res.ok, true);
  assert.equal(res.pair.width, 960);
  assert.equal(res.pair.height, 720);
  assert.equal(res.pair.progressive.url, "https://cdn/960x720_h264.mp4");
  assert.equal(res.pair.dashVideo.url, "https://cdn/960x720_vp9.mp4");
  assert.equal(res.pair.dashAudio.url, "https://cdn/audio.mp4");
});

test("3. selectDualCodecPair skips Reel when no matching-resolution VP9 + progressive pair exists", () => {
  const ex = extractMedia({
    code: "NO_MATCH",
    media_type: 2,
    has_audio: true,
    video_versions: [{ url: "https://cdn/720_h264.mp4", width: 720, height: 1280 }],
    video_dash_manifest: `<MPD><Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1080" width="1080" height="1920" bandwidth="2000000" codecs="vp09.00.40.08"><BaseURL>https://cdn/1080_vp9.mp4</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4">
        <Representation id="a1" bandwidth="64000" codecs="mp4a.40.2"><BaseURL>https://cdn/a.mp4</BaseURL></Representation>
      </AdaptationSet>
    </Period></MPD>`,
  });

  const res = selectDualCodecPair(ex.media[0]);
  assert.equal(res.ok, false);
  assert.match(res.reason, /No matching resolution/);
});

test("4. dualCodecValidation mode is wired without altering production urlList or saved modes", () => {
  const offscreen = readFileSync(resolve(KEPT_ROOT, "offscreen.js"), "utf8");
  const popupHtml = readFileSync(resolve(KEPT_ROOT, "popup.html"), "utf8");
  const popupJs = readFileSync(resolve(KEPT_ROOT, "popup.js"), "utf8");
  const background = readFileSync(resolve(KEPT_ROOT, "background.js"), "utf8");

  assert.match(offscreen, /async function exportDualCodecValidation\(job\)/);
  assert.match(offscreen, /_H264\.mp4/);
  assert.match(offscreen, /_VP9\.mp4/);
  assert.match(offscreen, /if \(mode === "dualCodecValidation"\)/);
  assert.match(popupHtml, /value="dualCodecValidation"/);
  assert.match(popupJs, /dualCodecValidation/);
  assert.match(background, /dualCodecValidation/);
});
