// src/jobstore.js
//
// Persistent per-post download state for resumable URL-list jobs.
// Survives Chrome closing or laptop restarts via chrome.storage.local
// (or an in-memory/custom storage adapter in Node tests).

export function createMemoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    async get(key) {
      return { [key]: data[key] };
    },
    async set(obj) {
      Object.assign(data, obj);
    },
  };
}

export function getChromeStorage() {
  if (typeof chrome !== "undefined" && chrome?.storage?.local) {
    return chrome.storage.local;
  }
  return null;
}

export function computeUrlListKey(entries) {
  const codes = [...new Set(entries.map((e) => `${e.account || ""}:${e.shortcode}`))].sort().join("|");
  let hash = 2166136261;
  for (let i = 0; i < codes.length; i++) {
    hash ^= codes.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `urllist:job:${(hash >>> 0).toString(16)}`;
}

export class JobStore {
  constructor(jobKey, storage = getChromeStorage() || createMemoryStorage()) {
    this.jobKey = jobKey;
    this.storage = storage;
    this.state = { jobKey, status: "running", batches: {}, posts: {}, updatedAt: Date.now() };
  }

  async load() {
    const res = await this.storage.get(this.jobKey);
    if (res && res[this.jobKey] && typeof res[this.jobKey] === "object") {
      this.state = res[this.jobKey];
      if (!this.state.posts) this.state.posts = {};
      if (!this.state.batches) this.state.batches = {};
      if (!this.state.status) this.state.status = "running";
    }
    return this.state;
  }

  async updateBatch(batchId, info, { persist = false } = {}) {
    if (!this.state.batches) this.state.batches = {};
    this.state.batches[batchId] = {
      ...(this.state.batches[batchId] || {}),
      ...info,
      batchId,
      checkpointAt: Date.now(),
    };
    if (persist) await this.save();
  }

  async setJobStatus(status, { persist = true } = {}) {
    this.state.status = status;
    if (persist) await this.save();
  }

  async save() {
    this.state.updatedAt = Date.now();
    await this.storage.set({ [this.jobKey]: this.state });
  }

  isCompleted(shortcode) {
    const rec = this.state.posts[shortcode];
    return !!(rec && rec.status === "completed" && rec.sha256);
  }

  async markCompleted(entry, { sha256, fileSize, verification, files }, { persist = true } = {}) {
    const prev = this.state.posts[entry.shortcode] || {};
    this.state.posts[entry.shortcode] = {
      archive_id: entry.archive_id || prev.archive_id || null,
      account: entry.account || prev.account || null,
      url: entry.url || prev.url || "",
      status: "completed",
      sha256,
      fileSize,
      files: files || prev.files || [],
      verification: verification || null,
      retryCount: prev.retryCount || 0,
      retryHistory: prev.retryHistory || [],
      updatedAt: Date.now(),
    };
    if (persist) await this.save();
  }

  async markFailed(entry, { status = "failed", error }, { persist = true } = {}) {
    const prev = this.state.posts[entry.shortcode] || {};
    const history = Array.isArray(prev.retryHistory) ? [...prev.retryHistory] : [];
    history.push({ at: Date.now(), status, error: String(error || "Unknown error") });
    this.state.posts[entry.shortcode] = {
      archive_id: entry.archive_id || prev.archive_id || null,
      account: entry.account || prev.account || null,
      url: entry.url || prev.url || "",
      status,
      partialPath: prev.partialPath || null,
      downloadedBytes: prev.downloadedBytes || 0,
      expectedTotalBytes: prev.expectedTotalBytes || 0,
      supportsRange: prev.supportsRange ?? null,
      retryCount: (prev.retryCount || 0) + 1,
      retryHistory: history.slice(-10),
      updatedAt: Date.now(),
    };
    if (persist) await this.save();
  }

  async updatePartial(
    entry,
    { partialPath = null, downloadedBytes = 0, expectedTotalBytes = 0, state = "waiting_to_resume", sourceUrl = "", supportsRange = null } = {},
    { persist = true } = {}
  ) {
    const prev = this.state.posts[entry.shortcode] || {};
    this.state.posts[entry.shortcode] = {
      ...prev,
      archive_id: entry.archive_id || prev.archive_id || null,
      account: entry.account || prev.account || null,
      url: sourceUrl || entry.url || prev.url || "",
      status: state,
      partialPath: partialPath ?? prev.partialPath ?? null,
      downloadedBytes: Number(downloadedBytes) || 0,
      expectedTotalBytes: Number(expectedTotalBytes) || prev.expectedTotalBytes || 0,
      supportsRange: supportsRange ?? prev.supportsRange ?? null,
      updatedAt: Date.now(),
    };
    if (persist) await this.save();
  }
}
