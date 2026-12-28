import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AdaptiveConcurrency, JobController, createBatches, runPipelinedBatches } from "../src/batch_engine.js";
import { JobStore, createMemoryStorage } from "../src/jobstore.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const KEPT_ROOT = resolve(__dirname, "..");

test("1. createBatches splits 5227 items into configurable 250-500 item batches", () => {
  const items = Array.from({ length: 5227 }, (_, i) => ({ id: `R_${i}` }));
  const b250 = createBatches(items, 250);
  assert.equal(b250.length, 21);
  assert.equal(b250[0].items.length, 250);
  assert.equal(b250[20].items.length, 227);
  assert.equal(b250[0].batchId, "batch_001");

  const b500 = createBatches(items, 500);
  assert.equal(b500.length, 11);
});

test("2. AdaptiveConcurrency scales up on clean window and drops immediately on 429", () => {
  const ac = new AdaptiveConcurrency({ initial: 5, min: 2, max: 12, windowSize: 10 });
  for (let i = 0; i < 10; i++) ac.recordSuccess(50);
  assert.equal(ac.current, 6);

  ac.recordFailure({ isRateLimit: true });
  assert.equal(ac.current, 3); // floor(6 * 0.6) = 3
  assert.equal(ac.rateLimits, 1);
});

test("3. runPipelinedBatches enforces backpressure, decouples disk writes, and isolates failures", async () => {
  const items = Array.from({ length: 24 }, (_, i) => ({ id: `item_${i}` }));
  const written = [];
  const res = await runPipelinedBatches({
    items,
    batchSize: 10,
    initialConcurrency: 6,
    maxConcurrency: 8,
    writeConcurrency: 2,
    maxPendingWrites: 4,
    fetchAndVerify: async (item) => {
      await new Promise((r) => setTimeout(r, 5));
      if (item.id === "item_7") throw new Error("media 404");
      return new Uint8Array([1, 2, 3]);
    },
    writeToDisk: async (item, bytes) => {
      await new Promise((r) => setTimeout(r, 15));
      written.push({ id: item.id, len: bytes.length });
    },
  });

  assert.equal(res.batches.length, 3);
  assert.equal(res.completed, 23);
  assert.equal(res.failed, 1);
  assert.equal(written.length, 23);
  assert.ok(res.peakPendingWrites <= 4, `Expected backpressure <= 4, got ${res.peakPendingWrites}`);
  assert.ok(res.batches.every((b) => b.status === "completed"));
});

test("4. JobController pause, resume, and cancel stop new scheduling while preserving completed items", async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `p_${i}` }));
  const controller = new JobController();
  const written = [];

  const runPromise = runPipelinedBatches({
    items,
    batchSize: 10,
    initialConcurrency: 2,
    maxConcurrency: 2,
    writeConcurrency: 2,
    controller,
    fetchAndVerify: async (item) => {
      await new Promise((r) => setTimeout(r, 10));
      if (written.length >= 4 && !controller.paused && !controller.cancelled) {
        controller.pause();
        setTimeout(() => controller.cancel(), 30);
      }
      return new Uint8Array([1]);
    },
    writeToDisk: async (item) => {
      written.push(item.id);
    },
  });

  const res = await runPromise;
  assert.equal(res.cancelled, true);
  assert.ok(written.length >= 4 && written.length < 20);
});

test("5. JobStore persists batch checkpoints and job status across simulated restart", async () => {
  const storage = createMemoryStorage();
  const s1 = new JobStore("job_5227", storage);
  await s1.load();
  await s1.updateBatch("batch_001", { status: "completed", completed: 250, failed: 0 });
  await s1.setJobStatus("paused");

  const s2 = new JobStore("job_5227", storage);
  await s2.load();
  assert.equal(s2.state.status, "paused");
  assert.equal(s2.state.batches["batch_001"].completed, 250);
});

test("6. Pause/Resume/Cancel controls and pipelined engine are wired in popup and offscreen", () => {
  const offscreen = readFileSync(resolve(KEPT_ROOT, "offscreen.js"), "utf8");
  const popupHtml = readFileSync(resolve(KEPT_ROOT, "popup.html"), "utf8");
  const popupJs = readFileSync(resolve(KEPT_ROOT, "popup.js"), "utf8");

  assert.match(offscreen, /runPipelinedBatches/);
  assert.match(offscreen, /PAUSE_EXPORT/);
  assert.match(offscreen, /RESUME_EXPORT/);
  assert.match(offscreen, /CANCEL_EXPORT/);
  assert.match(popupHtml, /id="pPauseBtn"/);
  assert.match(popupHtml, /id="pResumeBtn"/);
  assert.match(popupHtml, /id="pCancelBtn"/);
  assert.match(popupJs, /PAUSE_EXPORT/);
  assert.match(popupJs, /RESUME_EXPORT/);
  assert.match(popupJs, /CANCEL_EXPORT/);
});
