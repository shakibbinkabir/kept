import test from "node:test";
import assert from "node:assert/strict";
import { resolveUrlList } from "../src/urllist.js";
import { AdaptiveConcurrency } from "../src/batch_engine.js";
import { extractMedia, shortcodeToMediaId } from "../src/igapi.js";

test("1. resolveUrlList scales adaptive concurrency up on clean windows and drops on 429", async () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({
    shortcode: `CODE_${String(i).padStart(4, "0")}`,
    url: `https://www.instagram.com/reel/CODE_${String(i).padStart(4, "0")}/`,
    account: "Account_1",
  }));

  const adaptive = new AdaptiveConcurrency({ initial: 3, min: 1, max: 6, windowSize: 10 });
  const res = await resolveUrlList(entries, {
    concurrency: 3,
    maxConcurrency: 6,
    adaptive,
    cache: new Map(),
    shortcodeToIdFn: () => "12345",
    getMediaInfoFn: async () => ({
      media_type: 2,
      video_versions: [{ url: "https://cdn/v.mp4", width: 1080, height: 1920 }],
    }),
    extractFn: extractMedia,
  });

  assert.equal(res.resolved.length, 20);
  assert.ok(res.counters.finalConcurrency >= 4, `Expected scale-up >= 4, got ${res.counters.finalConcurrency}`);

  // Now simulate 429 rate-limit drop
  const adaptive429 = new AdaptiveConcurrency({ initial: 5, min: 1, max: 6, windowSize: 10 });
  const res429 = await resolveUrlList(entries.slice(0, 3), {
    concurrency: 5,
    maxConcurrency: 6,
    adaptive: adaptive429,
    cache: new Map(),
    shortcodeToIdFn: shortcodeToMediaId,
    getMediaInfoFn: async () => {
      const err = new Error("Rate limited 429");
      err.status = 429;
      throw err;
    },
    extractFn: extractMedia,
  });
  assert.equal(res429.counters.rateLimits, 3);
  assert.equal(res429.counters.finalConcurrency, 1);
});

test("2. resolveUrlList emits onBatchReady chunks (12) for pipelined discovery-to-download", async () => {
  const entries = Array.from({ length: 25 }, (_, i) => ({
    shortcode: `BATCH_${i}`,
    url: `https://www.instagram.com/reel/BATCH_${i}/`,
    account: "Account_1",
  }));
  const batches = [];
  const res = await resolveUrlList(entries, {
    concurrency: 3,
    maxConcurrency: 5,
    batchSize: 12,
    onBatchReady: (chunk) => batches.push(chunk.length),
    cache: new Map(),
    shortcodeToIdFn: () => "999",
    getMediaInfoFn: async () => ({
      media_type: 2,
      video_versions: [{ url: "https://cdn/v.mp4", width: 1080, height: 1920 }],
    }),
    extractFn: extractMedia,
  });
  assert.equal(res.resolved.length, 25);
  assert.deepEqual(batches, [12, 12, 1]);
});
