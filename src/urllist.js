// src/urllist.js
//
// Minimal URL-list PoC resolver over Kept's existing single-post pipeline
// (shortcodeToMediaId -> getMediaInfo -> extractMedia).

import { extractMedia, getMediaInfo, shortcodeToMediaId } from "./igapi.js";
import { AdaptiveConcurrency } from "./batch_engine.js";

const URL_SHORTCODE_RE = /instagram\.com\/(?:[^/?#]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)(?=[/?#]|$)/i;
const BARE_SHORTCODE_RE = /^[A-Za-z0-9_-]{8,20}$/;

export function parseUrlShortcode(url, { allowBare = false } = {}) {
  const s = String(url || "").trim();
  const m = URL_SHORTCODE_RE.exec(s);
  if (m) return m[1];
  return allowBare && BARE_SHORTCODE_RE.test(s) ? s : "";
}

/**
 * Parse a newline-separated string, array of URLs, or manifest array/JSON into
 * deduplicated { url, shortcode, account, archive_id, saved_at_raw } entries.
 */
export function parseUrlListInput(input, { allowBareShortcodes = false } = {}) {
  let rawItems = [];
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      const parsed = JSON.parse(trimmed);
      rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.items) ? parsed.items : []);
    } else {
      rawItems = trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    }
  } else if (Array.isArray(input)) {
    rawItems = input;
  }

  const out = [];
  const seen = new Set();
  const invalid = [];

  for (const item of rawItems) {
    const isObj = item && typeof item === "object";
    const url = String(isObj ? (item.original_url || item.url || "") : item).trim();
    const shortcode = String((isObj && (item.ig_post_id || item.shortcode)) || parseUrlShortcode(url, { allowBare: allowBareShortcodes })).trim();
    if (!shortcode) {
      invalid.push({ url, error: "Could not extract Instagram shortcode from URL" });
      continue;
    }
    if (seen.has(shortcode)) continue;
    seen.add(shortcode);
    out.push({
      url: url || `https://www.instagram.com/p/${shortcode}/`,
      shortcode,
      account: isObj ? String(item.account_id || item.account || "") : "",
      archive_id: isObj ? String(item.archive_id || "") : "",
      saved_at_raw: isObj ? String(item.saved_at_raw || "") : "",
    });
  }
  return { entries: out, invalid };
}

export const DEFAULT_DISCOVERY_CONCURRENCY = 3;
export const MAX_DISCOVERY_CONCURRENCY = 6;
export const sharedDiscoveryCache = new Map();

/**
 * Resolve each entry via Kept's existing getMediaInfo(shortcodeToMediaId(code)) -> extractMedia().
 * Uses AdaptiveConcurrency (conservative start, AIMD scale-up on clean windows, immediate drop on 429),
 * in-memory job caching (keyed by account + shortcode), and optional `onBatchReady` pipelining.
 */
export async function resolveUrlList(
  entries,
  {
    concurrency = DEFAULT_DISCOVERY_CONCURRENCY,
    maxConcurrency = MAX_DISCOVERY_CONCURRENCY,
    adaptive = null,
    cache = sharedDiscoveryCache,
    cacheTtlMs = 15 * 60 * 1000,
    batchSize = 12,
    onBatchReady = null,
    shortcodeToIdFn = shortcodeToMediaId,
    getMediaInfoFn = getMediaInfo,
    extractFn = extractMedia,
    onProgress = null,
    onCounters = null,
  } = {}
) {
  const initLimit = Math.max(1, Math.min(MAX_DISCOVERY_CONCURRENCY, Number(concurrency) || DEFAULT_DISCOVERY_CONCURRENCY));
  const maxLimit = Math.max(initLimit, Math.min(MAX_DISCOVERY_CONCURRENCY, Number(maxConcurrency) || initLimit));
  const controller = adaptive || new AdaptiveConcurrency({ initial: initLimit, min: 1, max: maxLimit, windowSize: 15 });

  const resolvedSlots = new Array(entries.length);
  const failureSlots = new Array(entries.length);
  const telemetrySlots = new Array(entries.length);
  const counters = {
    parsed: entries.length,
    identified: 0,
    metadataRetrieved: 0,
    readyForDownload: 0,
    downloadsCompleted: 0,
    failed: 0,
    rateLimits: 0,
    cacheHits: 0,
    networkRequests: 0,
    finalConcurrency: controller.current,
  };
  onCounters?.({ ...counters });

  let cursor = 0;
  let completed = 0;
  let pendingBatch = [];

  async function worker(workerId) {
    while (cursor < entries.length) {
      if (workerId >= controller.current) {
        await new Promise((r) => setTimeout(r, 20));
        if (workerId >= controller.current) continue;
      }
      const idx = cursor++;
      if (idx >= entries.length) break;
      const entry = entries[idx];
      const cacheKey = `${entry.account || "default"}:${entry.shortcode}`;
      const t0 = performance.now();
      let idMs = 0;
      let mediaInfoMs = 0;
      let extractMs = 0;
      let cacheHit = false;
      try {
        const tId0 = performance.now();
        const mediaId = shortcodeToIdFn(entry.shortcode);
        idMs = +(performance.now() - tId0).toFixed(2);
        counters.identified++;

        const cached = cache.get(cacheKey);
        let ex;
        if (cached && Date.now() - cached.cachedAt <= cacheTtlMs) {
          ex = cached.ex;
          cacheHit = true;
          counters.cacheHits++;
        } else {
          const tInfo0 = performance.now();
          const raw = await getMediaInfoFn(mediaId);
          mediaInfoMs = +(performance.now() - tInfo0).toFixed(2);
          counters.networkRequests++;

          const tExt0 = performance.now();
          ex = extractFn(raw);
          extractMs = +(performance.now() - tExt0).toFixed(2);
          if (ex.shortcode && ex.shortcode !== entry.shortcode) {
            throw new Error(`Shortcode mismatch: expected ${entry.shortcode}, got ${ex.shortcode}`);
          }
          cache.set(cacheKey, { ex, cachedAt: Date.now() });
          controller.recordSuccess(mediaInfoMs);
        }
        counters.metadataRetrieved++;
        if (Array.isArray(ex.media) && ex.media.some((m) => !m.isThumb)) {
          counters.readyForDownload++;
        }
        const primaryVideo = ex.media?.find((m) => m.isVideo);
        const renditions = primaryVideo?.availableRenditions || [];
        telemetrySlots[idx] = {
          shortcode: entry.shortcode,
          archive_id: entry.archive_id || null,
          cache_hit: cacheHit,
          network_requests: cacheHit ? 0 : 1,
          id_resolve_ms: idMs,
          media_info_ms: mediaInfoMs,
          extract_ms: extractMs,
          total_discovery_ms: +(performance.now() - t0).toFixed(2),
          rendition_count: renditions.length,
        };
        const item = { entry, ex };
        resolvedSlots[idx] = item;
        if (onBatchReady) {
          pendingBatch.push(item);
          if (pendingBatch.length >= batchSize) {
            const flush = pendingBatch.splice(0, pendingBatch.length);
            onBatchReady(flush);
          }
        }
      } catch (err) {
        const msg = err?.message || String(err);
        const is429 = err?.status === 429 || /\b429\b/.test(msg);
        if (is429) counters.rateLimits++;
        controller.recordFailure({ isRateLimit: is429 });
        const status = err?.status === 404 ? "unavailable" : "failed";
        counters.failed++;
        failureSlots[idx] = {
          shortcode: entry.shortcode,
          url: entry.url,
          account: entry.account,
          archive_id: entry.archive_id,
          status,
          error: msg,
        };
      } finally {
        completed++;
        counters.finalConcurrency = controller.current;
        onCounters?.({ ...counters });
        onProgress?.(completed, entries.length, entry.shortcode, { ...counters });
      }
    }
  }

  const workers = Array.from({ length: Math.min(maxLimit, Math.max(1, entries.length)) }, (_, i) => worker(i));
  await Promise.all(workers);
  if (onBatchReady && pendingBatch.length) {
    onBatchReady(pendingBatch.splice(0, pendingBatch.length));
  }

  return {
    resolved: resolvedSlots.filter(Boolean),
    failures: failureSlots.filter(Boolean),
    telemetry: telemetrySlots.filter(Boolean),
    counters,
  };
}
