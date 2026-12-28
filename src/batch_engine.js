// src/batch_engine.js
//
// High-throughput parallel batch download engine with:
//   - Master queue + configurable batch scheduling (250-500 items/batch)
//   - Shared global concurrency cap across concurrent batches
//   - Conservative AIMD adaptive concurrency controller
//   - Independent network, verification, and bounded disk-write pipelines
//   - Graceful Pause / Resume / Cancel controls

export class ThroughputMonitor {
  constructor() {
    this.startedAt = Date.now();
    this.totalBytes = 0;
    this.completedFiles = 0;
    this.failedFiles = 0;
    this.retriedFiles = 0;
    this.activeDownloads = 0;
    this.samples = [];
  }

  startDownload() {
    this.activeDownloads++;
  }

  recordRetry() {
    this.retriedFiles++;
  }

  recordDownload(bytes, durationMs) {
    this.activeDownloads = Math.max(0, this.activeDownloads - 1);
    const b = Math.max(0, Number(bytes) || 0);
    const sec = Math.max(0.001, (Number(durationMs) || 1) / 1000);
    this.totalBytes += b;
    this.completedFiles++;
    const fileMBps = b / 1e6 / sec;
    this.samples.push({ bytes: b, durationMs: Math.round(sec * 1000), mbps: Number(fileMBps.toFixed(3)) });
    if (this.samples.length > 200) this.samples.shift();
    return fileMBps;
  }

  recordFailure() {
    this.activeDownloads = Math.max(0, this.activeDownloads - 1);
    this.failedFiles++;
  }

  snapshot(now = Date.now()) {
    const elapsedSec = Math.max(0.001, (now - this.startedAt) / 1000);
    const aggregateMBps = this.totalBytes / 1e6 / elapsedSec;
    return {
      totalBytes: this.totalBytes,
      totalMB: Number((this.totalBytes / 1e6).toFixed(3)),
      completedFiles: this.completedFiles,
      failedFiles: this.failedFiles,
      retriedFiles: this.retriedFiles,
      activeDownloads: this.activeDownloads,
      elapsedSec: Number(elapsedSec.toFixed(3)),
      aggregateMBps: Number(aggregateMBps.toFixed(3)),
    };
  }
}

export class AdaptiveConcurrency {
  constructor({
    initial = 5,
    min = 2,
    max = 16,
    windowSize = 20,
    maxFailureRate = 0.15,
  } = {}) {
    this.min = Math.max(1, min);
    this.max = Math.max(this.min, max);
    this.current = Math.max(this.min, Math.min(this.max, initial));
    this.windowSize = windowSize;
    this.maxFailureRate = maxFailureRate;
    this.successes = 0;
    this.failures = 0;
    this.rateLimits = 0;
    this.history = [];
  }

  recordSuccess(latencyMs = 0) {
    this.successes++;
    this._maybeAdjust(latencyMs);
  }

  recordFailure({ isRateLimit = false } = {}) {
    this.failures++;
    if (isRateLimit) {
      this.rateLimits++;
      const next = Math.max(this.min, Math.floor(this.current * 0.6));
      if (next !== this.current) {
        this.current = next;
        this.history.push({ at: Date.now(), reason: "rate_limit_429", concurrency: this.current });
      }
      this.successes = 0;
      this.failures = 0;
      return;
    }
    this._maybeAdjust(0);
  }

  _maybeAdjust() {
    const total = this.successes + this.failures;
    if (total < this.windowSize) return;
    const failRate = this.failures / total;
    if (failRate >= this.maxFailureRate && this.current > this.min) {
      this.current = Math.max(this.min, Math.floor(this.current * 0.7));
      this.history.push({ at: Date.now(), reason: "high_failure_rate", concurrency: this.current });
    } else if (failRate <= 0.02 && this.current < this.max) {
      this.current = Math.min(this.max, this.current + 1);
      this.history.push({ at: Date.now(), reason: "clean_window", concurrency: this.current });
    }
    this.successes = 0;
    this.failures = 0;
  }
}

export class JobController {
  constructor() {
    this.paused = false;
    this.cancelled = false;
    this._waiters = [];
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    const list = this._waiters.splice(0);
    for (const resolve of list) resolve();
  }

  cancel() {
    this.cancelled = true;
    this.resume();
  }

  async waitIfPaused() {
    while (this.paused && !this.cancelled) {
      await new Promise((resolve) => this._waiters.push(resolve));
    }
  }
}

export function createBatches(items, batchSize = 250) {
  const size = Math.max(1, Number(batchSize) || 250);
  const batches = [];
  for (let i = 0; i < items.length; i += size) {
    const slice = items.slice(i, i + size);
    batches.push({
      batchId: `batch_${String(batches.length + 1).padStart(3, "0")}`,
      index: batches.length,
      items: slice,
      status: "pending",
    });
  }
  return batches;
}

/**
 * Execute batches concurrently under a shared global worker ceiling, with
 * decoupled network fetch+verify and bounded disk-write backpressure.
 */
export async function runPipelinedBatches({
  items,
  batchSize = 250,
  initialConcurrency = 5,
  maxConcurrency = 16,
  writeConcurrency = 4,
  maxPendingWrites = 16,
  controller = new JobController(),
  adaptive = new AdaptiveConcurrency({ initial: initialConcurrency, max: maxConcurrency }),
  fetchAndVerify,
  writeToDisk,
  onBatchState = null,
  onProgress = null,
}) {
  const batches = createBatches(items, batchSize);
  const flat = [];
  for (const b of batches) {
    b.status = "running";
    b.completed = 0;
    b.failed = 0;
    onBatchState?.({ batchId: b.batchId, status: "running", total: b.items.length, completed: 0, failed: 0 });
    for (const item of b.items) flat.push({ batch: b, item });
  }

  let cursor = 0;
  let activeNet = 0;
  let activeWrites = 0;
  const writeQueue = [];
  let completedCount = 0;
  let failedCount = 0;
  let peakPendingWrites = 0;
  const backpressureWaiters = [];
  const writeDoneWaiters = [];

  const notifyBackpressure = () => {
    while (writeQueue.length + activeWrites < maxPendingWrites && backpressureWaiters.length) {
      backpressureWaiters.shift()();
      break; // wake one waiter per freed write slot to prevent thundering-herd overshoot
    }
  };

  async function waitBackpressure() {
    while (writeQueue.length + activeWrites >= maxPendingWrites && !controller.cancelled) {
      await new Promise((r) => backpressureWaiters.push(r));
    }
  }

  async function writeWorker() {
    while (!controller.cancelled || writeQueue.length > 0) {
      if (writeQueue.length === 0) {
        if (activeNet === 0 && cursor >= flat.length) break;
        await new Promise((r) => writeDoneWaiters.push(r));
        continue;
      }
      const task = writeQueue.shift();
      activeWrites++;
      try {
        await writeToDisk(task.item, task.payload);
        task.batch.completed++;
        completedCount++;
      } catch (err) {
        task.batch.failed++;
        failedCount++;
        task.onError?.(err);
      } finally {
        activeWrites--;
        notifyBackpressure();
        onProgress?.({ completed: completedCount, failed: failedCount, total: flat.length, concurrency: adaptive.current });
      }
    }
  }

  function wakeWriters() {
    while (writeDoneWaiters.length) writeDoneWaiters.shift()();
  }

  async function netWorker(workerId) {
    while (cursor < flat.length && !controller.cancelled) {
      await controller.waitIfPaused();
      if (controller.cancelled) break;
      if (workerId >= adaptive.current) {
        await new Promise((r) => setTimeout(r, 20));
        if (workerId >= adaptive.current) continue;
      }
      const idx = cursor++;
      if (idx >= flat.length) break;
      const slot = flat[idx];
      activeNet++;
      const t0 = performance.now();
      try {
        const payload = await fetchAndVerify(slot.item);
        adaptive.recordSuccess(performance.now() - t0);
        await waitBackpressure();
        writeQueue.push({ batch: slot.batch, item: slot.item, payload });
        peakPendingWrites = Math.max(peakPendingWrites, writeQueue.length);
        wakeWriters();
      } catch (err) {
        const is429 = err?.status === 429 || /\b429\b/.test(String(err?.message || ""));
        adaptive.recordFailure({ isRateLimit: is429 });
        slot.batch.failed++;
        failedCount++;
        onProgress?.({ completed: completedCount, failed: failedCount, total: flat.length, concurrency: adaptive.current });
      } finally {
        activeNet--;
        wakeWriters();
      }
    }
  }

  const writers = Array.from({ length: Math.min(writeConcurrency, Math.max(1, flat.length)) }, () => writeWorker());
  const netWorkers = Array.from({ length: Math.min(maxConcurrency, Math.max(1, flat.length)) }, (_, i) => netWorker(i));
  await Promise.all(netWorkers);
  wakeWriters();
  await Promise.all(writers);

  for (const b of batches) {
    b.status = controller.cancelled
      ? "cancelled"
      : controller.paused
        ? "paused"
        : b.failed > 0 && b.completed === 0
          ? "failed"
          : "completed";
    onBatchState?.({
      batchId: b.batchId,
      status: b.status,
      total: b.items.length,
      completed: b.completed,
      failed: b.failed,
    });
  }

  return {
    batches,
    completed: completedCount,
    failed: failedCount,
    total: flat.length,
    peakPendingWrites,
    finalConcurrency: adaptive.current,
    cancelled: controller.cancelled,
  };
}
