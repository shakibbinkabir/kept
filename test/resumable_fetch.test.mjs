import test from "node:test";
import assert from "node:assert/strict";
import { fetchWithRangeResume, DOWNLOAD_STATES } from "../src/resumable_fetch.js";
import { JobStore, createMemoryStorage } from "../src/jobstore.js";
import { JobController } from "../src/batch_engine.js";

const FULL_DATA = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

function makeResponse(status, bytes, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(k.toLowerCase()) || null },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

test("1. Already completed file is skipped without fetching", async () => {
  let calls = 0;
  const res = await fetchWithRangeResume("https://example.com/v.mp4", {
    existingBytes: FULL_DATA,
    expectedTotalBytes: FULL_DATA.byteLength,
    fetchFn: async () => { calls++; throw new Error("should not fetch"); },
  });
  assert.equal(calls, 0);
  assert.equal(res.skippedCompleted, true);
  assert.equal(res.state, DOWNLOAD_STATES.COMPLETED);
  assert.deepEqual(res.bytes, FULL_DATA);
});

test("2. Partial file resumes via HTTP 206 Range without restarting from zero", async () => {
  const seenRanges = [];
  const res = await fetchWithRangeResume("https://example.com/v.mp4", {
    existingBytes: FULL_DATA.slice(0, 4),
    expectedTotalBytes: FULL_DATA.byteLength,
    fetchFn: async (_url, opts) => {
      seenRanges.push(opts?.headers?.Range || "");
      return makeResponse(206, FULL_DATA.slice(4), {
        "content-range": "bytes 4-9/10",
        "accept-ranges": "bytes",
      });
    },
  });
  assert.deepEqual(seenRanges, ["bytes=4-"]);
  assert.equal(res.resumed, true);
  assert.equal(res.supportsRange, true);
  assert.equal(res.state, DOWNLOAD_STATES.COMPLETED);
  assert.deepEqual(res.bytes, FULL_DATA);
});

test("3. Network interruption waits to resume and retries preserving partial bytes", async () => {
  const states = [];
  let attempt = 0;
  const res = await fetchWithRangeResume("https://example.com/v.mp4", {
    existingBytes: FULL_DATA.slice(0, 5),
    expectedTotalBytes: FULL_DATA.byteLength,
    retryDelayMs: 0,
    onState: (s) => states.push(s.state),
    fetchFn: async (_url, opts) => {
      attempt++;
      if (attempt === 1) throw new Error("Network disconnected");
      assert.equal(opts.headers.Range, "bytes=5-");
      return makeResponse(206, FULL_DATA.slice(5), { "content-range": "bytes 5-9/10" });
    },
  });
  assert.ok(states.includes(DOWNLOAD_STATES.WAITING_TO_RESUME));
  assert.ok(states.includes(DOWNLOAD_STATES.RESUMING));
  assert.equal(res.state, DOWNLOAD_STATES.COMPLETED);
  assert.deepEqual(res.bytes, FULL_DATA);
});

test("4. Source without Range support (200 OK) reports limitation and retries full download", async () => {
  const res = await fetchWithRangeResume("https://example.com/v.mp4", {
    existingBytes: FULL_DATA.slice(0, 3),
    expectedTotalBytes: FULL_DATA.byteLength,
    fetchFn: async () => makeResponse(200, FULL_DATA, { "content-length": "10", "accept-ranges": "none" }),
  });
  assert.equal(res.supportsRange, false);
  assert.equal(res.resumed, false);
  assert.equal(res.state, DOWNLOAD_STATES.COMPLETED);
  assert.deepEqual(res.bytes, FULL_DATA);
});

test("5. Pause/resume controller simulates sleep/wake cleanly", async () => {
  const controller = new JobController();
  controller.pause();
  const states = [];
  const p = fetchWithRangeResume("https://example.com/v.mp4", {
    existingBytes: FULL_DATA.slice(0, 6),
    expectedTotalBytes: FULL_DATA.byteLength,
    controller,
    onState: (s) => states.push(s.state),
    fetchFn: async () => makeResponse(206, FULL_DATA.slice(6), { "content-range": "bytes 6-9/10" }),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(states.includes(DOWNLOAD_STATES.PAUSED));
  controller.resume();
  const res = await p;
  assert.equal(res.state, DOWNLOAD_STATES.COMPLETED);
  assert.deepEqual(res.bytes, FULL_DATA);
});

test("6. JobStore persists partial checkpoint across simulated service-worker restart", async () => {
  const storage = createMemoryStorage();
  const s1 = new JobStore("urllist:job:test", storage);
  await s1.updatePartial(
    { shortcode: "ABC123", archive_id: "IG-A2-R-000001", account: "Account_2", url: "https://www.instagram.com/reel/ABC123/" },
    { partialPath: "part/ABC123.part", downloadedBytes: 4096, expectedTotalBytes: 8192, state: DOWNLOAD_STATES.WAITING_TO_RESUME, supportsRange: true }
  );
  // Fresh JobStore instance simulates service-worker restart
  const s2 = new JobStore("urllist:job:test", storage);
  await s2.load();
  const rec = s2.state.posts.ABC123;
  assert.equal(rec.status, DOWNLOAD_STATES.WAITING_TO_RESUME);
  assert.equal(rec.downloadedBytes, 4096);
  assert.equal(rec.expectedTotalBytes, 8192);
  assert.equal(rec.partialPath, "part/ABC123.part");
  assert.equal(rec.supportsRange, true);
});
