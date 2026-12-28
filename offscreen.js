// offscreen.js
//
// The export engine. Runs inside an offscreen document so it can:
//   - fetch instagram.com's API with the user's session (host permission)
//   - fetch CDN media bytes cross-origin (host permission bypasses CORS)
//   - URL.createObjectURL the finished ZIP (unavailable in a service worker)
//
// It receives one job at a time from background.js, streams progress back, and
// hands the finished blob URL + filename to the service worker to download.

import { createZip, createZipParts } from "./src/zip.js";
import { planMedia, chatFolder, chatText, chatJson, chatMarkdown } from "./src/chatarchive.js";
import { chatPage, inboxPage } from "./src/chatpage.js";
import { pad, dateStr, sanitize, ident, fileBase, savedExportName } from "./src/names.js";
import { profilePage } from "./src/profilepage.js";
import { usersCsv, snapshotOf, compare } from "./src/audience.js";
import { muxDash, selectAndFetchBestVideo, inspectMp4Tracks } from "./src/mp4mux.js";
import { sha256, evidenceFiles } from "./src/evidence.js";
import { parseUrlListInput, resolveUrlList, sharedDiscoveryCache } from "./src/urllist.js";
import { selectDualCodecPair } from "./src/dualcodec.js";
import { JobStore, computeUrlListKey } from "./src/jobstore.js";
import { AdaptiveConcurrency, JobController, ThroughputMonitor, runPipelinedBatches } from "./src/batch_engine.js";
import {
  DEFAULT_HOST_URL,
  checkHostHealth,
  estimateMediaBytes,
  filterManualSelection,
  markItemFailedOnHost,
  registerJobWithHost,
  setHostJobStatus,
  writeFileToHost,
} from "./src/host_client.js";
import {
  resolveUser,
  paginateFeed,
  paginateReels,
  extractMedia,
  shortcodeToMediaId,
  getMediaInfo,
  getReel,
  getHighlightsTray,
  getCollections,
  paginateSaved,
  findUnassignedSavedPosts,
  paginateTagged,
  getReels,
  paginateFriends,
  getComments,
  getViewerUsername,
  setWaitReporter,
  idSources,
  IGError,
} from "./src/igapi.js";

const MEDIA_CONCURRENCY = 6;
const textEncoder = new TextEncoder();

let lastBlobUrl = null;
const chatParts = new Map(); // jobId -> chats received so far
const pickCache = new Map(); // "user:mode" -> Map(shortcode -> item), from the picker's listing
const listStops = new Set(); // listing jobs the picker asked to stop
const jobControllers = new Map(); // jobId -> JobController (Pause / Resume / Cancel)

/* ===== messaging ===== */

function send(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

// What happened during each export, for evidence mode's log.
const logs = new Map(); // jobId -> [{ at, text }]
const lastPhase = new Map();
function log(jobId, text) {
  if (!logs.has(jobId)) logs.set(jobId, []);
  logs.get(jobId).push({ at: Date.now(), text });
}

function progress(jobId, phase, done, total, message) {
  if (message) log(jobId, message);
  else if (phase !== lastPhase.get(jobId)) log(jobId, phase);
  lastPhase.set(jobId, phase);
  send({ type: "EXPORT_PROGRESS", jobId, phase, done, total, message });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== "offscreen") return;

  // A save button on instagram.com.
  if (msg.type === "QUICK_SAVE") {
    quickSave(msg).then(sendResponse, (err) => sendResponse({ error: err?.message || "Couldn't save that." }));
    return true;
  }

  // The popup's collection list (your saved collections).
  if (msg.type === "GET_COLLECTIONS") {
    getCollections().then((collections) => sendResponse({ collections }), (err) => sendResponse({ error: err?.message || "Couldn't load your collections." }));
    return true;
  }

  if (msg.type === "RUN_EXPORT") {
    runExport(msg.job);
  } else if (msg.type === "RUN_CHAT_EXPORT") {
    runChatExport({ ...msg.job, chats: [msg.job.chat] });
  } else if (msg.type === "CHAT_PART") {
    // Several chats arrive one by one from bridge.js, then CHAT_PARTS_DONE.
    if (!chatParts.has(msg.jobId)) chatParts.set(msg.jobId, []);
    chatParts.get(msg.jobId).push(msg.chat);
    progress(msg.jobId, "chats", chatParts.get(msg.jobId).length, null, `${chatParts.get(msg.jobId).length} chats loaded`);
  } else if (msg.type === "CHAT_PARTS_DONE") {
    runChatExport({ jobId: msg.jobId, chats: chatParts.get(msg.jobId) || [], options: msg.options });
    chatParts.delete(msg.jobId);
  } else if (msg.type === "RUN_LIST") {
    runList(msg);
  } else if (msg.type === "RUN_LIST_STOP") {
    listStops.add(msg.jobId);
  } else if (msg.type === "RUN_CHECK") {
    runCheck(msg.jobId);
  } else if (msg.type === "PAUSE_EXPORT" && msg.jobId) {
    jobControllers.get(msg.jobId)?.pause();
    setHostJobStatus(msg.jobId, "paused");
  } else if (msg.type === "RESUME_EXPORT" && msg.jobId) {
    jobControllers.get(msg.jobId)?.resume();
    setHostJobStatus(msg.jobId, "running");
  } else if (msg.type === "CANCEL_EXPORT" && msg.jobId) {
    jobControllers.get(msg.jobId)?.cancel();
    setHostJobStatus(msg.jobId, "cancelled");
  } else if (msg.type === "REVOKE" && msg.url) {
    if (msg.url === lastBlobUrl) lastBlobUrl = null;
    URL.revokeObjectURL(msg.url);
  }
});

/* ===== small utilities ===== */

function nowStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function fetchBytes(url, maxRetries = 3) {
  // credentials omitted: CDN media is public and sending IG cookies to the
  // CDN can trigger 403s. Host permission still lets us read the body.
  let attempt = 0;
  for (;;) {
    try {
      const res = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(30000) });
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= maxRetries) {
        throw new Error(`media ${res.status}`);
      }
      const retryAfter = Number(res.headers?.get?.("retry-after") || 0);
      const baseMs = retryAfter > 0 ? retryAfter * 1000 : 1000 * Math.pow(2, attempt);
      const jitterMs = Math.random() * 500;
      attempt++;
      await new Promise((r) => setTimeout(r, baseMs + jitterMs));
    } catch (err) {
      if (attempt >= maxRetries || (err?.message && err.message.startsWith("media 4") && !err.message.startsWith("media 429"))) {
        throw err;
      }
      attempt++;
      await new Promise((r) => setTimeout(r, 800 * attempt + Math.random() * 400));
    }
  }
}

// Instagram's CDN serves most images as WebP even where the API implies JPEG,
// so name image files by what the bytes actually are.
function imageExt(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "webp";
  return null;
}

function withRealExt(path, bytes) {
  const ext = /\.(jpg|png|webp)$/.test(path) && imageExt(bytes);
  return ext ? path.replace(/\.\w+$/, `.${ext}`) : path;
}

// Run `worker` over `items` with bounded concurrency, preserving index order.
async function mapPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx], idx);
      }
    }
  );
  await Promise.all(runners);
  return results;
}

// A story / highlight item is a single logical media; grab its primary file
// (the video or image) and ignore the video poster thumbnail.
function primaryMedia(ex) {
  return ex.media.find((m) => !m.isThumb) || null;
}

// Fetch a queue of { path, url | bytes, id?, time? } into the sink with
// file-level progress, fixing each q.path's extension to the real file type in
// place, so indexes built afterwards match what was saved. An item (q.id) is
// done once all of its files are saved. Returns { failed, total, saved }.
async function fetchQueue(job, queue, label, sink) {
  const total = queue.length;
  const left = new Map();
  const bad = new Set();
  const saved = new Set();
  const inFlight = new Set();
  const postErrors = new Map();
  for (const q of queue) if (q.id) left.set(q.id, (left.get(q.id) || 0) + 1);

  const controller = jobControllers.get(job.jobId) || new JobController();
  jobControllers.set(job.jobId, controller);

  const monitor = new ThroughputMonitor();
  let done = 0;
  let failed = 0;
  let totalBytes = 0;
  let lastProgressAt = 0;
  const report = (force = false) => {
    const now = performance.now();
    if (force || done === total || now - lastProgressAt >= 1000) {
      lastProgressAt = now;
      const snap = monitor.snapshot();
      const speedLabel = snap.aggregateMBps > 0 ? ` · ${snap.aggregateMBps.toFixed(2)} MB/s (${snap.totalMB.toFixed(1)} MB, ${snap.activeDownloads} active)` : "";
      progress(job.jobId, controller.paused ? "paused" : "downloading", done, total, `Downloading ${done}/${total} ${label}${speedLabel}`);
    }
  };

  const primaryItems = queue.filter((q) => !q.isThumb && !q.bytes);
  const sideItems = queue.filter((q) => q.isThumb || q.bytes);

  progress(job.jobId, "downloading", 0, total, `Downloading ${total} ${label}…`);

  if (primaryItems.length) {
    const initConc = Math.max(1, Math.min(16, Number(job.options?.downloadConcurrency) || 6));
    const maxConc = Math.max(initConc, Math.min(16, Number(job.options?.maxDownloadConcurrency) || 12));
    await runPipelinedBatches({
      items: primaryItems,
      batchSize: Number(job.options?.batchSize) || 250,
      initialConcurrency: initConc,
      maxConcurrency: maxConc,
      writeConcurrency: 4,
      maxPendingWrites: 16,
      controller,
      adaptive: new AdaptiveConcurrency({ initial: initConc, min: 2, max: maxConc, windowSize: 10 }),
      fetchAndVerify: async (q) => {
        if (inFlight.has(q.path)) return null;
        inFlight.add(q.path);
        monitor.startDownload();
        const tXfer0 = performance.now();
        let bytes;
        let transferMs = 0;
        try {
          bytes = await fetchMedia(job, q);
          transferMs = +(performance.now() - tXfer0).toFixed(2);
          monitor.recordDownload(bytes.byteLength, transferMs);
          report();
        } catch (err) {
          monitor.recordFailure();
          report();
          throw err;
        }
        if (q.url) q.path = withRealExt(q.path, bytes);
        if (job.options?.jpg && /\.(webp|png)$/.test(q.path)) {
          bytes = await toJpg(bytes);
          q.path = q.path.replace(/\.(webp|png)$/, ".jpg");
        }
        let verifyMs = 0;
        if (/\.mp4$/i.test(q.path)) {
          const tVer0 = performance.now();
          const info = inspectMp4Tracks(bytes);
          verifyMs = +(performance.now() - tVer0).toFixed(2);
          if (!info.valid || !info.hasVideo || (q.hasAudio !== false && !info.hasAudio)) {
            throw new Error(`Verification failed (valid=${info.valid}, video=${info.hasVideo}, audio=${info.hasAudio})`);
          }
          q.verified = { ...q.verified, ...info, fileSize: bytes.length };
        } else {
          q.verified = { valid: bytes.length > 0, fileSize: bytes.length };
        }
        const tSha0 = performance.now();
        q.sha256 = await sha256(bytes);
        const sha256Ms = +(performance.now() - tSha0).toFixed(2);
        totalBytes += bytes.length;
        q.timings = { transfer_ms: transferMs, verify_ms: verifyMs, sha256_ms: sha256Ms };
        return bytes;
      },
      writeToDisk: async (q, bytes) => {
        if (!bytes) return;
        try {
          if (!(await sink.add(q.path, bytes, q.time, q.sha256))) throw new Error("not saved");
          saved.add(q.path);
        } finally {
          inFlight.delete(q.path);
          done++;
          report();
          if (q.id) {
            left.set(q.id, left.get(q.id) - 1);
            if (!left.get(q.id) && !bad.has(q.id)) sink.done(q.id);
          }
        }
      },
      onProgress: ({ failed: f }) => {
        // Track errors from network stage and keep progress moving on deleted/failed Reels
        if (f > failed) {
          done += f - failed;
          failed = f;
          report();
        }
      },
    });
  }

  // Reconcile any primary items that failed before reaching writeToDisk
  for (const q of primaryItems) {
    if (!saved.has(q.path)) {
      inFlight.delete(q.path);
      if (!bad.has(q.id)) {
        bad.add(q.id);
        if (q.id && !postErrors.has(q.id)) postErrors.set(q.id, "Download or verification failed");
      }
    }
  }
  failed = primaryItems.filter((q) => !saved.has(q.path)).length;

  // Independent side lane for thumbnails and captions so they never starve MP4 workers
  if (sideItems.length && !controller.cancelled) {
    await mapPool(sideItems, 4, async (q) => {
      if (controller.cancelled) return;
      await controller.waitIfPaused();
      if (controller.cancelled) return;
      try {
        const bytes = q.bytes || (await fetchMedia(job, q));
        if (q.url) q.path = withRealExt(q.path, bytes);
        if (!q.bytes) totalBytes += bytes.length;
        if (!(await sink.add(q.path, bytes, q.time))) throw new Error("not saved");
        saved.add(q.path);
      } catch (err) {
        failed++;
        bad.add(q.id);
        log(job.jobId, `failed: ${q.path} (${err?.message || "error"})`);
      } finally {
        done++;
        report();
        if (q.id) {
          left.set(q.id, left.get(q.id) - 1);
          if (!left.get(q.id) && !bad.has(q.id)) sink.done(q.id);
        }
      }
    });
  }

  report(true);
  jobControllers.delete(job.jobId);
  return { failed, total, saved, postErrors, totalBytes, cancelled: controller.cancelled };
}

// A video at its best: Instagram's separate DASH video and audio joined into
// one MP4 when that meets or beats the ordinary file; verified progressive
// stream otherwise; never silently returns a video-only MP4 when audio is expected.
async function fetchMedia(job, q) {
  if (q.isVideo || q.dash || q.progressiveCandidates) {
    return selectAndFetchBestVideo(
      {
        url: q.url,
        progressiveCandidates: q.progressiveCandidates,
        dash: q.dash,
        dashFallback: q.dashFallback,
        requireAudio: q.hasAudio !== false,
        bestVideo: job.options?.bestVideo !== false,
        strictQuality: q.strictQuality === true,
        allowQualityDowngrade: q.allowQualityDowngrade === true,
        onVerified: (info) => {
          q.verified = info;
        },
      },
      fetchBytes
    );
  }
  return fetchBytes(q.url);
}

// "Save images as JPG": Instagram serves most images as WebP.
async function toJpg(bytes) {
  const bitmap = await createImageBitmap(new Blob([bytes]));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0);
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 })).arrayBuffer());
}

// One click on instagram.com: save the photo or video you're looking at
// (the matching carousel item when it can tell which; the whole post if not).
async function quickSave({ code, hint, video, options = {} }) {
  if (!code) throw new IGError("Couldn't tell which post that is.", 0);
  const raw = await getMediaInfo(shortcodeToMediaId(code));
  const ex = extractMedia(raw);
  const files = ex.media.filter((m) => !m.isThumb);
  const name = (u) => (u || "").split("?")[0].split("/").pop();
  let picks = files;
  if (hint) {
    const match = files.filter((m) => !m.isVideo && name(m.url) === hint);
    if (match.length) picks = match;
  } else if (video) {
    const videos = files.filter((m) => m.isVideo);
    if (videos.length === 1) picks = videos;
  }
  const job = { jobId: `quick_${Date.now()}`, options };
  for (const m of picks) {
    let bytes = await fetchMedia(job, m);
    let ext = m.isVideo ? "mp4" : imageExt(bytes) || "jpg";
    if (options.jpg && (ext === "webp" || ext === "png")) {
      bytes = await toJpg(bytes);
      ext = "jpg";
    }
    const n = files.length > 1 ? `_${pad(files.indexOf(m) + 1)}` : "";
    if (!(await saveToFolder(`Instagram/${ident(ex.owner || "instagram")}/${dateStr(ex.takenAt)}_${ident(ex.shortcode || code)}${n}.${ext}`, bytes, job.jobId))) {
      throw new IGError("Chrome didn't save the file.", 0);
    }
  }
  return { ok: true, count: picks.length };
}

// "Only new": drop what an earlier export of this account already saved.
function skipSeen(job, items, idOf = (ex) => ex.shortcode) {
  const seen = new Set(job.seen || []);
  const fresh = items.filter((x) => !seen.has(idOf(x)));
  job.skipped = items.length - fresh.length;
  if (items.length && !fresh.length) throw new IGError("Nothing new since your last export.", 0);
  return fresh;
}

/* ===== saving: one ZIP, or files straight into a folder ===== */

// A ZIP is built in memory and capped at 4 GB. Folder mode hands each file to
// chrome.downloads as soon as it's fetched, into Downloads/Instagram/<root>/,
// so there's no size limit and a stopped export keeps what it saved.
function makeDirectDiskSink(job, hostUrl, itemKeyMap) {
  return {
    folder: true,
    directToDisk: true,
    entries: [],
    name: (ex, index) => fileBase(job.options?.pattern, { folder: true, username: ex.owner || "", takenAt: ex.takenAt, code: ex.shortcode, index }),
    async add(path, bytes, _time, precomputedSha = "") {
      const itemKey = itemKeyMap.get(path);
      if (!itemKey) return false;
      const expectedSha = precomputedSha || (await sha256(bytes));
      await writeFileToHost(itemKey, bytes, { expectedSha256: expectedSha, hostUrl });
      return true;
    },
    done() {},
    async finish(_zipName, summary) {
      logs.delete(job.jobId);
      lastPhase.delete(job.jobId);
      await setHostJobStatus(job.jobId, "completed", hostUrl);
      send({ type: "EXPORT_DONE", jobId: job.jobId, filename: "Instagram_Archive/ (Direct-to-Disk)", summary: { ...summary, skipped: job.skipped || 0 } });
    },
  };
}

function makeSink(job, root = "", username = "", zipTopDir = "") {
  const folder = !!job.options?.folder;
  const evidence = !!job.options?.evidence;
  const hashed = []; // [{ path, size, sha256 }] in evidence mode
  const entries = [];
  const ids = [];
  const stamp = nowStamp();
  const zipPath = (p) => (zipTopDir ? `${zipTopDir}/${p}` : p);
  const remember = (list) => job.seenKey && list.length && send({ type: "REMEMBER", key: job.seenKey, ids: list });
  let zipBytes = 0;
  const MAX_SAFE_ZIP_BYTES = 2.5 * 1024 * 1024 * 1024; // Avoid silent Chrome renderer OOM crash around ~3-4 GB
  return {
    folder,
    entries,
    name: (ex, index) => fileBase(job.options?.pattern, { folder, username: ex.owner || username, takenAt: ex.takenAt, code: ex.shortcode, index }),
    async add(path, bytes, time) {
      // Each run's index gets its own name, so repeat runs into one folder keep theirs.
      const perRun = !folder ? path : path === "index.json" ? `index_${stamp}.json` : path === "index.html" && !root.startsWith("chats/") ? `gallery_${stamp}.html` : path;
      if (evidence) hashed.push({ path: perRun, size: bytes.length, sha256: await sha256(bytes) });
      if (!folder) {
        zipBytes += bytes.byteLength || bytes.length || 0;
        if (zipBytes > MAX_SAFE_ZIP_BYTES) {
          throw new IGError("In-memory ZIP reached safe 2.5 GB browser limit. Enable 'Direct-to-Disk SQLite archive' (with kept_host.py) or 'Save as files in a folder' to avoid disappearing exports.", 0);
        }
        return entries.push({ path: zipPath(path), bytes, date: time ? new Date(time * 1000) : undefined }) > 0;
      }
      return saveToFolder(`Instagram/${root}/${perRun}`, bytes, job.jobId);
    },
    // In folder mode each finished item is remembered as it lands, so running
    // the export again with "only new" picks up where it stopped.
    done(id) {
      if (folder) remember([id]);
      else ids.push(id);
    },
    async finish(zipName, summary) {
      summary = { ...summary, skipped: job.skipped || 0 };
      if (evidence) {
        log(job.jobId, `finished: ${hashed.length} files`);
        const ev = await evidenceFiles(hashed, await evidenceContext(job, summary), logs.get(job.jobId) || []);
        for (const f of ev.files) {
          const bytes = textEncoder.encode(f.text);
          if (!folder) entries.push({ path: zipPath(f.path), bytes });
          else await saveToFolder(`Instagram/${root}/${f.path.replace("evidence/", `evidence_${stamp}/`)}`, bytes, job.jobId);
        }
        summary.fingerprint = ev.fingerprint;
      }
      logs.delete(job.jobId);
      lastPhase.delete(job.jobId);
      if (!folder) return finishBlob(job, createZipParts(entries).parts, zipName, summary, job.seenKey ? { key: job.seenKey, ids } : null);
      send({ type: "EXPORT_DONE", jobId: job.jobId, filename: `Downloads/Instagram/${root}/`, summary });
    },
  };
}

// A voice note's waveform for the chat page: 48 peaks, 0 to 1.
async function waveform(bytes) {
  const ctx = new OfflineAudioContext(1, 1, 44100);
  const data = (await ctx.decodeAudioData(bytes.slice().buffer)).getChannelData(0);
  const n = 48, step = Math.max(1, Math.floor(data.length / n));
  const peaks = [];
  for (let i = 0; i < n; i++) {
    let max = 0;
    for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j += 8) max = Math.max(max, Math.abs(data[j]));
    peaks.push(max);
  }
  const top = Math.max(...peaks) || 1;
  return peaks.map((p) => Math.round((p / top) * 100) / 100);
}

// Evidence mode's record of the export: what, by whom, when and where.
async function evidenceContext(job, summary) {
  const viewer = await chrome.runtime.sendMessage({ type: "IG_TAB", action: "VIEWER" }).catch(() => null);
  const username = await getViewerUsername();
  const off = -new Date().getTimezoneOffset();
  return {
    tool: "Kept",
    version: await fetch("/manifest.json").then((r) => r.json()).then((m) => m.version, () => ""), // offscreen pages have no getManifest()
    mode: job.mode || "chat",
    source: job.source || {},
    exportedBy: { id: viewer?.id || null, username },
    startedAt: job.startedAt || Date.now(),
    finishedAt: Date.now(),
    timezone: { name: Intl.DateTimeFormat().resolvedOptions().timeZone, offset: `${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}` },
    userAgent: navigator.userAgent,
    counts: summary,
  };
}

// "Include comments": comments.json and a readable comments.txt for each post.
function commentsText(c) {
  const when = (t) => (t ? new Date(t * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "");
  const one = (x, pad2) => `${pad2}@${x.username}${x.name ? ` (${x.name})` : ""} · ${when(x.created_at)}${x.likes ? ` · ${x.likes} likes` : ""}\n${pad2}${x.text.replace(/\n/g, "\n" + pad2)}`;
  const lines = [`${c.comments.length} of ${c.total} comments`, ""];
  for (const x of c.comments) {
    lines.push(one(x, ""));
    for (const r of x.replies || []) lines.push(one(r, "    ↳ "));
    if (x.reply_count > (x.replies || []).length) lines.push(`    ↳ … ${x.reply_count - (x.replies || []).length} more replies on Instagram`);
    lines.push("");
  }
  return lines.join("\n");
}
async function addComments(job, list, queue) {
  for (let i = 0; i < list.length; i++) {
    const { ex, base } = list[i];
    progress(job.jobId, "enumerating", i + 1, list.length, `Loading comments for ${i + 1} of ${list.length}…`);
    try {
      const c = await getComments(shortcodeToMediaId(ex.shortcode), { limit: 150 });
      const item = { id: ex.shortcode, time: ex.takenAt };
      queue.push({ path: `${base}.json`, bytes: textEncoder.encode(JSON.stringify({ post: `https://www.instagram.com/p/${ex.shortcode}/`, total: c.total, saved: c.comments.length, comments: c.comments }, null, 2)), ...item });
      queue.push({ path: `${base}.txt`, bytes: textEncoder.encode(commentsText(c)), ...item });
    } catch (err) {
      log(job.jobId, `comments failed for ${ex.shortcode}: ${err?.message || "error"}`);
    }
  }
}

async function saveToFolder(filename, bytes, jobId) {
  const type = MIME[filename.split(".").pop()] || "application/octet-stream";
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const resp = await chrome.runtime.sendMessage({ type: "SAVE_TO_FOLDER", url, filename, jobId }).catch(() => null);
  if (!resp?.ok) URL.revokeObjectURL(url);
  return !!resp?.ok;
}

/* ===== enumeration ===== */

// Collect normalized posts from a pager (the posts grid or the Reels tab),
// honoring the mode filter and the count/date filters. Returns newest-first.
async function collectItems(jobId, pager, modeFilter, filter) {
  const collected = [];
  const seen = new Set();
  const fromTs = filter?.fromDate ? Math.floor(Date.parse(filter.fromDate + "T00:00:00") / 1000) : null;
  const toTs = filter?.toDate ? Math.floor(Date.parse(filter.toDate + "T23:59:59") / 1000) : null;
  const n = Math.max(1, filter?.n | 0);
  const stopAt = String(filter?.stopAtShortcode || "").trim();
  let unpinned = 0;

  let stop = false;
  await pager((rawItems) => {
    for (const raw of rawItems) {
      const ex = extractMedia(raw);
      if (seen.has(ex.shortcode)) continue;
      seen.add(ex.shortcode);

      if (stopAt && ex.shortcode === stopAt) {
        stop = true;
        break;
      }

      if (filter?.type === "range") {
        if (fromTs && ex.takenAt && ex.takenAt < fromTs) {
          // Past the pinned posts the grid is newest-first: once we drop below
          // "from", nothing older can qualify, so stop paging entirely.
          if (ex.pinned) continue;
          stop = true;
          break;
        }
        if (toTs && ex.takenAt && ex.takenAt > toTs) continue;
      }

      if (!modeFilter(ex)) continue;

      collected.push(ex);
      progress(jobId, "enumerating", collected.length, null, `Found ${collected.length} items…`);

      // Pinned posts can be arbitrarily old, so only chronological ones count
      // towards "most recent N"; the sort below puts pinned ones in place.
      if (filter?.type === "recent" && !ex.pinned && ++unpinned >= n) {
        stop = true;
        break;
      }
    }
    return stop;
  });

  collected.sort((a, b) => b.takenAt - a.takenAt);
  if (filter?.type === "recent") return collected.slice(0, n);
  if (filter?.type === "oldest") return collected.slice(-n);
  return collected;
}

/* ===== the offline gallery (index.html) ===== */

// One gallery entry: the files that saved, a cover, and the post's details.
function galleryItem(ex, paths, saved, url = "", group = "") {
  const ok = paths.filter((p) => saved.has(p));
  const files = ok.filter((p) => !/_thumb\.\w+$/.test(p));
  const cover = files.find((p) => !/\.mp4$/.test(p)) || ok.find((p) => /_thumb\./.test(p)) || files[0];
  return { files, cover, caption: ex.caption || "", takenAt: ex.takenAt, kind: ex.kind, url, group, author: ex.owner || "" };
}
const addGallery = (sink, username, type, items) => sink.add("index.html", textEncoder.encode(profilePage({ username, type, items })));

/* ===== range filters for lists that aren't paged newest-first ===== */

// Everything, the newest or oldest n, or a From/To date range, by each item's time.
function byRange(items, filter, timeOf) {
  if (!filter || filter.type === "all") return items;
  const sorted = [...items].sort((a, b) => timeOf(b) - timeOf(a));
  const n = Math.max(1, filter.n | 0);
  if (filter.type === "recent") return sorted.slice(0, n);
  if (filter.type === "oldest") return sorted.slice(-n);
  const from = filter.fromDate ? Date.parse(filter.fromDate + "T00:00:00") / 1000 : -Infinity;
  const to = filter.toDate ? Date.parse(filter.toDate + "T23:59:59") / 1000 : Infinity;
  return sorted.filter((x) => timeOf(x) >= from && timeOf(x) <= to);
}

// Your story archive, by month. Whole days outside a date range aren't loaded.
async function exportArchive(job) {
  const { jobId } = job;
  const filter = job.options.filter || { type: "all" };
  progress(jobId, "enumerating", 0, null, "Loading your story archive…");
  const resp = await chrome.runtime.sendMessage({ type: "IG_TAB", action: "ARCHIVE_DAYS" });
  if (!resp?.days) throw new IGError(resp?.error || "Couldn't load your story archive.", resp?.status || 0);
  let days = resp.days.sort((a, b) => b.timestamp - a.timestamp);
  if (filter.type === "range") {
    const from = filter.fromDate ? Date.parse(filter.fromDate + "T00:00:00") / 1000 - 86400 : -Infinity;
    const to = filter.toDate ? Date.parse(filter.toDate + "T23:59:59") / 1000 + 86400 : Infinity;
    days = days.filter((d) => d.timestamp >= from && d.timestamp <= to);
  }
  let stories = [];
  for (let i = 0; i < days.length; i += 10) {
    for (const reel of await getReels(days.slice(i, i + 10).map((d) => d.id))) for (const raw of reel.items) stories.push(extractMedia(raw));
    progress(jobId, "enumerating", stories.length, null, `Found ${stories.length} archived stories…`);
    if (filter.type === "recent" && stories.length >= (filter.n | 0)) break; // days come newest first
  }
  stories = skipSeen(job, byRange(stories, filter, (ex) => ex.takenAt));
  if (!stories.length) throw new IGError("No archived stories found for this selection.", 0);

  const sink = makeSink(job, "you/archived-stories", "you");
  const month = (t) => dateStr(t).slice(0, 7);
  const queue = [];
  stories.forEach((ex, i) => {
    const m = primaryMedia(ex);
    if (m) queue.push({ path: `${month(ex.takenAt)}/${sink.name(ex, i + 1)}.${m.type}`, url: m.url, dash: m.dash, ex, id: ex.shortcode, time: ex.takenAt });
  });
  const { failed, total, saved } = await fetchQueue(job, queue, "stories", sink);
  const monthName = (t) => new Date(t * 1000).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
  await addGallery(sink, "you", "archived stories", queue.map((q) => galleryItem(q.ex, [q.path], saved, "", monthName(q.ex.takenAt))));
  await sink.add("index.json", textEncoder.encode(JSON.stringify({
    type: "archived stories",
    exported_at: nowStamp(),
    count: queue.length,
    items: queue.map((q) => ({ file: q.path, taken_at: q.ex.takenAt, date: dateStr(q.ex.takenAt), kind: q.ex.kind })),
  }, null, 2)));
  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`Archived_Stories_${nowStamp()}.zip`, { stories: total, failed });
}

/* ===== followers and following ===== */

// Your own lists in full, compared with your last snapshot; another account's
// capped at 1,000 each and paced slowly, so Instagram doesn't flag your account.
async function exportAudience(job, user) {
  const { jobId } = job;
  const own = job.mode === "myaudience";
  let id = user?.id;
  if (own) {
    const v = await chrome.runtime.sendMessage({ type: "IG_TAB", action: "VIEWER" });
    if (!v?.id) throw new IGError(v?.error || "Couldn't tell which account you're logged in as. Open instagram.com and try again.", 0);
    id = v.id;
  }
  const cap = own ? Infinity : 1000;
  const lists = {};
  for (const kind of ["followers", "following"]) {
    const byPk = new Map();
    await paginateFriends(id, kind, async (page) => {
      for (const u of page) byPk.set(String(u.pk), u);
      progress(jobId, "enumerating", byPk.size, null, `${kind === "followers" ? "Followers" : "Following"}: ${byPk.size.toLocaleString()} loaded…`);
      if (!own) await new Promise((r) => setTimeout(r, 2000 + Math.random() * 1000));
      return byPk.size >= cap;
    });
    lists[kind] = [...byPk.values()].slice(0, cap);
  }

  const name = own ? "you" : ident(user.username);
  const day = dateStr(Date.now() / 1000);
  const sink = makeSink(job, `${name}/audience`);
  const add = (file, text) => sink.add(file.includes(".") ? file.replace(".", `_${day}.`) : `${file}_${day}.csv`, textEncoder.encode(text));
  await add("followers", usersCsv(lists.followers));
  await add("following", usersCsv(lists.following));
  const summary = { followers: lists.followers.length, following: lists.following.length };
  const lines = [
    own ? "Your followers and following" : `@${user.username}'s followers and following`,
    `Saved by Kept on ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}`,
    "",
    `${summary.followers.toLocaleString()} followers · ${summary.following.toLocaleString()} following`,
  ];
  if (own) {
    const prev = job.snapshot?.id === id ? job.snapshot : null;
    const now = { ...snapshotOf(lists.followers, lists.following), id };
    const diff = compare(prev, now);
    const full = (list, users) => users.map((u) => list.find((x) => String(x.pk) === u.pk) || u);
    await add("not_following_back", usersCsv(full(lists.following, diff.notFollowingBack)));
    if (prev) {
      await add("new_followers", usersCsv(full(lists.followers, diff.newFollowers)));
      await add("unfollowers", usersCsv(diff.unfollowers));
      lines.push(`Since ${new Date(prev.at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}: ${diff.newFollowers.length} new followers, ${diff.unfollowers.length} unfollowed you.`);
    } else {
      lines.push("This is your first snapshot: next time, Kept also lists who followed and unfollowed you since today.");
    }
    lines.push(`${diff.notFollowingBack.length} accounts you follow don't follow you back.`);
    Object.assign(summary, { newFollowers: diff.newFollowers.length, unfollowers: diff.unfollowers.length, notBack: diff.notFollowingBack.length });
    // ponytail: saved before the download is confirmed; a cancelled save still moves the comparison point.
    send({ type: "AUDIENCE_SNAPSHOT", snapshot: now });
  } else {
    lines.push("", "Instagram shows other people only part of a large account's follower list; these files have what it showed, up to 1,000 accounts each, loaded slowly so Instagram doesn't flag your account.");
  }
  await add("summary.txt", lines.join("\r\n") + "\r\n");
  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`${name}_Followers_${nowStamp()}.zip`, summary);
}

/* ===== picking before exporting ===== */

// The items ticked in the picker: from its listing when it's still in memory,
// otherwise by paging the account again and keeping just those codes.
async function pickedOr(job, user, collect) {
  const only = job.options.only;
  if (!only?.length) return collect();
  const cache = pickCache.get(`${user.username.toLowerCase()}:${job.mode}`);
  const hits = only.map((code) => cache?.get(code)).filter(Boolean);
  const items = hits.length === only.length ? hits : (await collect()).filter((ex) => only.includes(ex.shortcode));
  return items.sort((a, b) => b.takenAt - a.takenAt);
}

// Lists an account's posts, images or reels (or its highlights) for the
// picker page, a page at a time, until done or asked to stop.
async function runList({ jobId, username, mode }) {
  setWaitReporter((until) => send({ type: "PICK_WAIT", jobId, until }));
  try {
    const user = await resolveUser(username);
    if (!user.can_view) throw new IGError(`@${user.username} is private and you don't follow them.`, 403);
    if (mode === "highlights") {
      const tray = await getHighlightsTray(user.id);
      send({ type: "PICK_ITEMS", jobId, username: user.username, items: tray.map((h) => ({ id: h.id, title: h.title, thumb: h.cover })) });
    } else {
      const cache = new Map();
      pickCache.set(`${user.username.toLowerCase()}:${mode}`, cache);
      const want = mode === "reels" ? (ex) => ex.kind === "reel" : mode === "images" ? (ex) => ex.media.some((m) => !m.isVideo && !m.isThumb) : () => true;
      const pager = mode === "reels" ? (cb) => paginateReels(user.id, cb) : (cb) => paginateFeed(user.username, cb);
      await pager((rawItems) => {
        const items = [];
        for (const raw of rawItems) {
          const ex = extractMedia(raw);
          if (!ex.shortcode || cache.has(ex.shortcode) || !want(ex)) continue;
          cache.set(ex.shortcode, ex);
          items.push({ code: ex.shortcode, takenAt: ex.takenAt, kind: ex.kind, thumb: ex.thumb, files: ex.media.filter((m) => !m.isThumb).length, caption: ex.caption.slice(0, 160), pinned: ex.pinned });
        }
        if (items.length) send({ type: "PICK_ITEMS", jobId, username: user.username, items });
        return listStops.has(jobId);
      });
    }
    send({ type: "PICK_DONE", jobId, stopped: listStops.has(jobId) });
  } catch (err) {
    send({ type: "PICK_ERROR", jobId, error: err?.message || "Couldn't list that account." });
  } finally {
    listStops.delete(jobId);
    setWaitReporter(null);
  }
}

/* ===== packaging ===== */

// Build the per-post file list (names + urls) from a normalized item.
// `imagesOnly` drops videos and their poster thumbnails.
function planPostFiles(post, { imagesOnly = false } = {}) {
  const files = [];
  let slot = 0;
  for (const m of post.media) {
    if (m.isThumb) {
      if (imagesOnly) continue;
      files.push({ name: `${pad(slot)}_thumb.jpg`, url: m.url, isThumb: true });
      continue;
    }
    if (imagesOnly && m.isVideo) continue;
    slot++;
    files.push({
      name: `${pad(slot)}.${m.type}`,
      url: m.url,
      dash: m.dash,
      isVideo: m.isVideo,
      progressiveCandidates: m.progressiveCandidates,
      dashFallback: m.dashFallback,
      hasAudio: m.hasAudio,
      availableRenditions: m.availableRenditions,
    });
  }
  return files;
}

// Shared pipeline for the foldered ZIP modes (posts / images).
async function exportFolderedZip(job, user, { imagesOnly, tagged = false }) {
  const { jobId } = job;
  // Images-only counts posts that have an image, so "most recent 5" means five
  // posts with images, not the five newest posts minus the reels among them.
  const hasImage = (ex) => ex.media.some((m) => !m.isVideo && !m.isThumb);
  const grid = tagged ? (onItems) => paginateTagged(user.id, onItems) : (onItems) => paginateFeed(user.username, onItems);
  const items = skipSeen(job, await pickedOr(job, user, () => collectItems(jobId, grid, imagesOnly ? hasImage : () => true, job.options.filter)));

  // Attach a planned file list to each post; drop posts that contribute nothing.
  const posts = [];
  for (const post of items) {
    const files = planPostFiles(post, { imagesOnly });
    if (files.length === 0) continue;
    posts.push({ post, files });
  }

  if (posts.length === 0) {
    throw new IGError(
      imagesOnly ? "No images found for this selection." : "No posts found for this selection.",
      0
    );
  }

  // Flatten to a download queue (captions too) for real file-level progress.
  const suffix = tagged ? "tagged" : imagesOnly ? "images" : "posts";
  const sink = makeSink(job, `${ident(user.username)}/${suffix}`, user.username);
  const queue = [];
  posts.forEach((p, i) => {
    const folder = sink.name(p.post, i + 1);
    const item = { id: p.post.shortcode, time: p.post.takenAt };
    p.folder = folder;
    for (const f of p.files) queue.push({ path: `${folder}/${f.name}`, url: f.url, dash: f.dash, file: f, ...item });
    if (p.post.caption) queue.push({ path: `${folder}/caption.txt`, bytes: textEncoder.encode(p.post.caption), ...item });
  });

  if (job.options.comments) await addComments(job, posts.map((p) => ({ ex: p.post, base: `${p.folder}/comments` })), queue);
  const { failed, total, saved } = await fetchQueue(job, queue, "files", sink);
  for (const q of queue) if (q.file) q.file.name = q.path.slice(q.path.indexOf("/") + 1);
  await addGallery(sink, user.username, suffix, posts.map((p) => galleryItem(p.post, p.files.map((f) => `${p.folder}/${f.name}`), saved, `https://www.instagram.com/p/${p.post.shortcode}/`)));

  // A top-level index.json.
  const index = [];
  posts.forEach((p, i) => {
    index.push({
      index: i + 1,
      folder: p.folder,
      shortcode: p.post.shortcode,
      taken_at: p.post.takenAt,
      date: dateStr(p.post.takenAt),
      kind: p.post.kind,
      url: `https://www.instagram.com/p/${p.post.shortcode}/`,
      caption: p.post.caption,
      files: p.files.map((f) => f.name),
    });
  });
  await sink.add("index.json", textEncoder.encode(JSON.stringify({ username: user.username, exported_at: nowStamp(), count: posts.length, posts: index }, null, 2)));

  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`${ident(user.username)}_${suffix}_${nowStamp()}.zip`, { posts: posts.length, files: total, failed });
}

async function exportReels(job, user) {
  const { jobId } = job;
  // The Reels tab, not the grid: reels can be hidden from the posts grid.
  const tab = (onItems) => paginateReels(user.id, onItems);
  const reels = skipSeen(job, await pickedOr(job, user, () => collectItems(jobId, tab, (ex) => ex.kind === "reel", job.options.filter)));
  if (reels.length === 0) throw new IGError("No reels found for this selection.", 0);

  const sink = makeSink(job, `${ident(user.username)}/reels`, user.username);
  const queue = [];
  reels.forEach((r, i) => {
    const video = r.media.find((m) => m.isVideo);
    if (!video) return;
    queue.push({ path: `${sink.name(r, i + 1)}.mp4`, url: video.url, dash: video.dash, post: r, id: r.shortcode, time: r.takenAt });
  });

  if (job.options.comments) await addComments(job, queue.filter((q) => q.post).map((q) => ({ ex: q.post, base: q.path.replace(/\.mp4$/, ".comments") })), queue);
  const { failed, total, saved } = await fetchQueue(job, queue, "reels", sink);
  await addGallery(sink, user.username, "reels", queue.map((q) => galleryItem(q.post, [q.path], saved, `https://www.instagram.com/reel/${q.post.shortcode}/`)));
  await sink.add("index.json", textEncoder.encode(JSON.stringify({
      username: user.username,
      exported_at: nowStamp(),
      count: queue.length,
      reels: queue.map((q, i) => ({
        index: i + 1,
        file: q.path,
        shortcode: q.post.shortcode,
        taken_at: q.post.takenAt,
        date: dateStr(q.post.takenAt),
        url: `https://www.instagram.com/reel/${q.post.shortcode}/`,
        caption: q.post.caption,
      })),
  }, null, 2)));

  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`${ident(user.username)}_reels_${nowStamp()}.zip`, { reels: total, failed });
}

async function exportStories(job, user) {
  const { jobId } = job;
  progress(jobId, "enumerating", 0, null, "Loading stories…");
  const { items: rawItems } = await getReel(user.id);

  const sink = makeSink(job, `${ident(user.username)}/stories`, user.username);
  const queue = [];
  skipSeen(job, rawItems.map(extractMedia)).forEach((ex, i) => {
    const m = primaryMedia(ex);
    if (!m) return;
    queue.push({ path: `${sink.name(ex, i + 1)}.${m.type}`, url: m.url, dash: m.dash, ex, id: ex.shortcode, time: ex.takenAt });
  });

  if (queue.length === 0) {
    throw new IGError(`@${user.username} has no active stories right now.`, 0);
  }
  progress(jobId, "enumerating", queue.length, null, `Found ${queue.length} stories…`);

  const { failed, total, saved } = await fetchQueue(job, queue, "stories", sink);
  await addGallery(sink, user.username, "stories", queue.map((q) => galleryItem(q.ex, [q.path], saved)));
  await sink.add("index.json", textEncoder.encode(JSON.stringify({
      username: user.username,
      exported_at: nowStamp(),
      type: "stories",
      count: queue.length,
      items: queue.map((q, i) => ({
        index: i + 1,
        file: q.path,
        taken_at: q.ex.takenAt,
        date: dateStr(q.ex.takenAt),
        kind: q.ex.kind,
      })),
  }, null, 2)));

  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`${ident(user.username)}_stories_${nowStamp()}.zip`, { stories: total, failed });
}

// `user` is null when exporting just the highlight open in the tab — the
// highlight itself says who owns it, so no username is needed.
async function exportHighlights(job, user) {
  const { jobId } = job;
  progress(jobId, "enumerating", 0, null, "Loading highlights…");
  const wantId = job.options.highlightId
    ? String(job.options.highlightId).replace(/^highlight:/, "")
    : null;
  let selected = wantId ? [{ id: wantId, title: "" }] : await getHighlightsTray(user.id);
  if (!wantId && job.options.highlightIds?.length) selected = selected.filter((h) => job.options.highlightIds.includes(h.id));
  if (selected.length === 0) throw new IGError(`@${user.username} has no highlights.`, 0);

  let owner = user?.username || "";
  let found = [];
  for (let hi = 0; hi < selected.length; hi++) {
    const h = selected[hi];
    const reel = await getReel(`highlight:${h.id}`);
    const title = h.title || reel.title || "Highlight";
    owner = owner || reel.owner;
    for (const raw of reel.items) {
      const ex = extractMedia(raw);
      const m = primaryMedia(ex);
      if (m) found.push({ ex, m, title, hi });
    }
    progress(jobId, "enumerating", found.length, null, `Scanned ${hi + 1}/${selected.length} highlights…`);
  }
  found = skipSeen(job, byRange(found, job.options.filter, (f) => f.ex.takenAt), (f) => f.ex.shortcode);
  if (found.length === 0) throw new IGError("No downloadable media found in those highlights for this selection.", 0);

  // One folder per highlight. Folder mode names it by title alone, since
  // the tray order (and so the number) changes as highlights are added.
  const sink = makeSink(job, `${ident(owner || "instagram")}/highlights`, owner);
  const perFolder = {};
  const queue = found.map((f) => {
    const folder = sink.folder ? sanitize(f.title) : `${pad(f.hi + 1, 2)}_${sanitize(f.title)}`;
    perFolder[folder] = (perFolder[folder] || 0) + 1;
    return { path: `${folder}/${sink.name(f.ex, perFolder[folder])}.${f.m.type}`, url: f.m.url, dash: f.m.dash, ex: f.ex, title: f.title, id: f.ex.shortcode, time: f.ex.takenAt };
  });
  // Each highlight's cover image, as cover.jpg in its folder.
  const covers = [];
  for (const f of found) {
    const h = selected[f.hi];
    const folder = sink.folder ? sanitize(f.title) : `${pad(f.hi + 1, 2)}_${sanitize(f.title)}`;
    if (h?.cover && !covers.some((c) => c.path.startsWith(folder + "/"))) covers.push({ path: `${folder}/cover.jpg`, url: h.cover });
  }
  queue.push(...covers);

  const { failed, total, saved } = await fetchQueue(job, queue, "items", sink);
  await addGallery(sink, owner, "highlights", queue.filter((q) => q.ex).map((q) => galleryItem(q.ex, [q.path], saved, "", q.title)));
  await sink.add("index.json", textEncoder.encode(JSON.stringify({
      username: owner,
      exported_at: nowStamp(),
      type: "highlights",
      highlights: selected.length,
      count: queue.filter((q) => q.ex).length,
      covers: queue.filter((q) => !q.ex && saved.has(q.path)).map((q) => q.path),
      items: queue.filter((q) => q.ex).map((q, i) => ({
        index: i + 1,
        file: q.path,
        highlight: q.title,
        taken_at: q.ex.takenAt,
        date: dateStr(q.ex.takenAt),
        kind: q.ex.kind,
      })),
  }, null, 2)));

  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`${ident(owner || "instagram")}_highlights_${nowStamp()}.zip`, { highlights: new Set(found.map((f) => f.hi)).size, files: total, failed });
}

// Your saved posts: everything ("all"), one collection (its id), or every
// collection you made ("every"), each in its own folder. Every post keeps its
// author, link, date and caption; the gallery groups them by collection.
async function exportSaved(job) {
  const { jobId } = job;
  const which = job.options.collection || "all";
  progress(jobId, "resolving", null, null, "Loading your collections…");
  let targets = [{ id: "all", name: "All saved posts" }];
  if (which === "unassigned") {
    targets = [{ id: "unassigned", name: "Unassigned Posts" }];
  } else if (which !== "all") {
    const cols = await getCollections();
    targets = which === "every" ? cols.filter((c) => !c.auto) : cols.filter((c) => c.id === which);
    if (!targets.length) throw new IGError(which === "every" ? "You have no collections yet." : "That collection wasn't found.", 0);
  }
  const several = targets.length > 1;
  const stamp = nowStamp();
  const exportBase = savedExportName(which, targets[0]?.name, stamp);
  const label = which === "all" ? "All_Saved_Posts" : which === "unassigned" ? "Unassigned_Posts" : several ? "collections" : (sanitize(targets[0].name) !== "untitled" ? sanitize(targets[0].name) : "Unknown_Collection");
  const sink = makeSink(job, `saved/${label}`, "", exportBase);
  const groups = [];
  let skipped = 0;

  if (which === "unassigned") {
    const { unassignedItems } = await findUnassignedSavedPosts({
      onProgress: (msg) => progress(jobId, "enumerating", 0, null, msg),
    });
    const filtered = byRange(unassignedItems, job.options.filter, (ex) => ex.takenAt);
    let items;
    try {
      items = skipSeen(job, filtered);
    } catch {
      items = [];
      skipped = filtered.length;
    }
    groups.push({ col: targets[0], items });
  } else {
    for (const col of targets) {
      progress(jobId, "enumerating", 0, null, `Loading ${col.name}…`);
      const found = await collectItems(jobId, (onItems) => paginateSaved(col.id, onItems), () => true, job.options.filter);
      let items;
      try {
        items = skipSeen(job, found);
      } catch {
        items = []; // all of this collection was saved before
        job.skipped = found.length;
      }
      skipped += job.skipped || 0;
      groups.push({ col, items });
    }
  }
  job.skipped = skipped;
  if (!groups.some((g) => g.items.length)) {
    throw new IGError(
      skipped
        ? "Nothing new since your last export."
        : which === "unassigned"
          ? "No unassigned saved posts found."
          : "No saved posts found for this selection.",
      0
    );
  }

  const queue = [];
  const posts = [];
  for (const { col, items } of groups) {
    items.forEach((ex, i) => {
      const files = planPostFiles(ex);
      if (!files.length) return;
      const folder = `${several ? sanitize(col.name) + "/" : ""}${sink.name(ex, i + 1)}`;
      const item = { id: ex.shortcode, time: ex.takenAt };
      for (const f of files) {
        queue.push({
          path: `${folder}/${f.name}`,
          url: f.url,
          dash: f.dash,
          isVideo: f.isVideo,
          isThumb: !!f.isThumb,
          progressiveCandidates: f.progressiveCandidates,
          dashFallback: f.dashFallback,
          hasAudio: f.hasAudio,
          file: f,
          ...item,
        });
      }
      if (ex.caption) queue.push({ path: `${folder}/caption.txt`, bytes: textEncoder.encode(ex.caption), ...item });
      posts.push({ ex, files, folder, collection: col.name });
    });
  }
  if (job.options.comments) await addComments(job, posts.map((p) => ({ ex: p.ex, base: `${p.folder}/comments` })), queue);
  const { failed, total, saved } = await fetchQueue(job, queue, "files", sink);
  for (const q of queue) if (q.file) q.file.name = q.path.slice(q.path.lastIndexOf("/") + 1);

  const url = (ex) => `https://www.instagram.com/p/${ex.shortcode}/`;
  await addGallery(sink, "you", several ? "saved collections" : `saved · ${targets[0].name}`, posts.map((p) =>
    galleryItem(p.ex, p.files.map((f) => `${p.folder}/${f.name}`), saved, url(p.ex), several ? p.collection : "")));
  await sink.add("index.json", textEncoder.encode(JSON.stringify({
    type: "saved",
    exported_at: nowStamp(),
    collections: targets.map((c) => c.name),
    count: posts.length,
    posts: posts.map((p) => ({
      folder: p.folder,
      collection: p.collection,
      author: p.ex.owner,
      shortcode: p.ex.shortcode,
      url: url(p.ex),
      taken_at: p.ex.takenAt,
      date: dateStr(p.ex.takenAt),
      kind: p.ex.kind,
      caption: p.ex.caption,
      files: p.files.map((f) => f.name),
    })),
  }, null, 2)));

  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`${exportBase}.zip`, { posts: posts.length, files: total, failed });
}

async function exportProfilePic(job, user) {
  if (!user.profile_pic_url_hd) throw new IGError("No profile picture available.", 0);
  const bytes = await fetchBytes(user.profile_pic_url_hd);
  finishBlob(job, bytes, withRealExt(`${ident(user.username)}_profile.jpg`, bytes), { profilePic: 1 });
}

async function exportSinglePost(job) {
  const { jobId } = job;
  const code = job.options.shortcode;
  if (!code) throw new IGError("No post selected.", 0);

  progress(jobId, "enumerating", 1, 1, "Loading post…");
  const raw = await getMediaInfo(shortcodeToMediaId(code));
  const post = extractMedia(raw);
  const files = planPostFiles(post);
  if (files.length === 0) throw new IGError("That post has no downloadable media.", 0);

  const base = `${ident(raw.user?.username || job.username || post.shortcode)}_${ident(post.shortcode || code)}`;
  const sink = makeSink({ ...job, options: {} }); // one file or a small ZIP, never a folder
  const queue = files.map((f) => ({ path: f.name, url: f.url, time: post.takenAt }));
  const { failed, total } = await fetchQueue(job, queue, "files", sink);
  const { entries } = sink;
  if (entries.length === 0) throw new IGError("Couldn't download that post's media.", 0);

  // A lone media file with no caption is saved as-is rather than zipped.
  if (queue.length === 1 && !post.caption) {
    finishBlob(job, entries[0].bytes, `${base}.${entries[0].path.split(".").pop()}`, { files: 1 });
    return;
  }

  if (post.caption) await sink.add("caption.txt", textEncoder.encode(post.caption), post.takenAt);
  progress(jobId, "zipping", null, null, "Packaging ZIP…");
  await sink.finish(`${base}.zip`, { files: total, failed });
}

async function exportUrlList(job) {
  const { jobId } = job;
  const { entries, invalid } = parseUrlListInput(job.options?.urlList || "");
  if (!entries.length) {
    throw new IGError(
      invalid.length ? `No valid Instagram post/Reel URLs found (${invalid[0].error}).` : "Paste at least one Instagram post or Reel URL.",
      0
    );
  }

  const tTotal0 = performance.now();
  const stamp = nowStamp();
  const exportBase = `URL_List_${stamp}`;
  const hostUrl = job.options?.hostUrl || DEFAULT_HOST_URL;
  const hostOnline = job.options?.directToDisk ? (await checkHostHealth(hostUrl)).ok : false;
  if (job.options?.directToDisk && !hostOnline) {
    throw new IGError(`Direct-to-Disk host is offline (${hostUrl}). Start tools/kept/host/kept_host.py so large exports do not run in memory and disappear.`, 0);
  }
  const useDirectHost = !!job.options?.directToDisk && hostOnline;
  const itemKeyMap = new Map();
  const sink = useDirectHost
    ? makeDirectDiskSink(job, hostUrl, itemKeyMap)
    : makeSink(job, "url_list", "", exportBase);
  const store = new JobStore(job.options?.jobKey || computeUrlListKey(entries));
  await store.load();

  const seenSet = Array.isArray(job.seen) && job.seen.length ? new Set(job.seen) : null;
  const forceRedownload = job.options?.forceRedownload === true;
  const statusMap = new Map(
    Object.entries(store.state.posts || {}).map(([k, v]) => [k, v?.status || "pending"])
  );
  const selectedEntries = filterManualSelection(entries, {
    startSeq: job.options?.startSeq,
    endSeq: job.options?.endSeq,
    selectedShortcodes: job.options?.selectedShortcodes,
    retryFailedOnly: job.options?.retryFailedOnly === true,
    statusMap,
  });

  let skipped = 0;
  const pendingEntries = [];
  for (const entry of selectedEntries) {
    if (!forceRedownload && ((seenSet && seenSet.has(entry.shortcode)) || store.isCompleted(entry.shortcode))) {
      skipped++;
      continue;
    }
    pendingEntries.push(entry);
  }

  if (!pendingEntries.length) {
    throw new IGError("All supplied URLs are already completed and verified.", 0);
  }

  const discoveryConcurrency = Math.max(1, Math.min(5, Number(job.options?.discoveryConcurrency) || 3));
  const downloadConcurrency = Math.max(1, Math.min(MEDIA_CONCURRENCY, Number(job.options?.downloadConcurrency) || 5));
  job.options = { ...job.options, downloadConcurrency };

  const tDisc0 = performance.now();
  progress(jobId, "enumerating", 0, pendingEntries.length, `Discovering ${pendingEntries.length} URL${pendingEntries.length === 1 ? "" : "s"} (concurrency ${discoveryConcurrency})…`);
  const { resolved, failures, counters, telemetry } = await resolveUrlList(pendingEntries, {
    concurrency: discoveryConcurrency,
    cache: sharedDiscoveryCache,
    shortcodeToIdFn: shortcodeToMediaId,
    getMediaInfoFn: getMediaInfo,
    extractFn: extractMedia,
    onProgress: (done, total, code, c) =>
      progress(
        jobId,
        "enumerating",
        done,
        total,
        `Discovery: ${c.identified}/${c.parsed} identified · ${c.metadataRetrieved} metadata · ${c.readyForDownload} ready (${code})`
      ),
  });
  const discoveryMs = +(performance.now() - tDisc0).toFixed(2);

  for (const f of failures) {
    await store.markFailed(
      { shortcode: f.shortcode, url: f.url, account: f.account, archive_id: f.archive_id },
      { status: f.status, error: f.error },
      { persist: false }
    );
  }

  const primaryQueue = [];
  const thumbQueue = [];
  const captionQueue = [];
  const posts = [];
  resolved.forEach(({ entry, ex }, i) => {
    const files = planPostFiles(ex);
    if (!files.length) {
      failures.push({
        shortcode: ex.shortcode,
        url: entry.url,
        account: entry.account || null,
        archive_id: entry.archive_id || null,
        status: "unavailable",
        error: "No downloadable media streams found.",
      });
      return;
    }
    const folder = sink.name(ex, i + 1);
    const item = { id: ex.shortcode, time: ex.takenAt };
    const queueItems = [];
    for (const f of files) {
      const qi = {
        path: `${folder}/${f.name}`,
        url: f.url,
        dash: f.dash,
        isVideo: f.isVideo,
        isThumb: !!f.isThumb,
        progressiveCandidates: f.progressiveCandidates,
        dashFallback: f.dashFallback,
        hasAudio: f.hasAudio,
        strictQuality: job.options?.strictQuality !== false,
        allowQualityDowngrade: job.options?.allowQualityDowngrade === true,
        file: f,
        ...item,
      };
      if (f.isThumb) thumbQueue.push(qi);
      else primaryQueue.push(qi);
      queueItems.push(qi);
    }
    if (ex.caption) captionQueue.push({ path: `${folder}/caption.txt`, bytes: textEncoder.encode(ex.caption), ...item });
    posts.push({ entry, ex, files, folder, queueItems });
  });
  // Prioritise primary video/image streams ahead of thumbnails so thumbnails never starve video worker slots.
  const queue = [...primaryQueue, ...thumbQueue, ...captionQueue];
  job.skipped = skipped;

  if (useDirectHost && posts.length) {
    const regItems = [];
    for (const p of posts) {
      let slot = 0;
      for (const qi of p.queueItems) {
        const fileRole = qi.isThumb ? "thumb" : "primary";
        if (fileRole === "primary") slot++;
        const acct = p.entry.account || job.options?.accountId || "Account_1";
        const ext = qi.path.split(".").pop() || "mp4";
        const key = `${acct}:${p.ex.shortcode}:${fileRole}:${Math.max(1, slot)}`;
        itemKeyMap.set(qi.path, key);
        regItems.push({
          shortcode: p.ex.shortcode,
          archive_id: p.entry.archive_id || null,
          seq_num: p.entry.seq_num || 0,
          creator: p.ex.owner || null,
          saved_at_raw: p.entry.saved_at_raw || null,
          account_id: acct,
          original_url: p.entry.url,
          media_type: p.ex.kind === "image" ? "image" : "video",
          file_role: fileRole,
          slot: Math.max(1, slot),
          ext,
          expected_size: estimateMediaBytes(qi.dash || qi.progressiveCandidates?.[0], 0),
          rendition: qi.dash || qi.progressiveCandidates?.[0] || null,
        });
      }
    }
    const regRes = await registerJobWithHost(
      {
        job_id: jobId,
        account_id: job.options?.accountId || posts[0]?.entry?.account || "Account_1",
        mode: "urlList",
        discovery_ms: discoveryMs,
        force_redownload: forceRedownload,
        items: regItems,
      },
      hostUrl
    );
    if (regRes?.pending_keys) {
      const pendingSet = new Set(regRes.pending_keys);
      const filtered = queue.filter((qi) => !itemKeyMap.has(qi.path) || pendingSet.has(itemKeyMap.get(qi.path)));
      queue.length = 0;
      queue.push(...filtered);
      job.skipped += regRes.skipped_completed || 0;
    }
  }

  const tXfer0 = performance.now();
  const { failed, total, saved, postErrors, totalBytes } = posts.length
    ? await fetchQueue(job, queue, "files", sink)
    : { failed: 0, total: 0, saved: new Set(), postErrors: new Map(), totalBytes: 0 };
  const mediaTransferMs = +(performance.now() - tXfer0).toFixed(2);
  for (const q of queue) if (q.file) q.file.name = q.path.slice(q.path.lastIndexOf("/") + 1);

  const tStore0 = performance.now();
  const postRecords = [];
  for (const p of posts) {
    const mediaPaths = p.files.map((f) => `${p.folder}/${f.name}`);
    const allSaved = mediaPaths.every((mp) => saved.has(mp));
    const primaryVideoItem = p.queueItems.find((qi) => qi.isVideo) || p.queueItems[0];
    const verification = primaryVideoItem?.verified || null;
    const primarySha = primaryVideoItem?.sha256 || null;
    const availableRenditions = p.files.find((f) => Array.isArray(f.availableRenditions))?.availableRenditions || [];

    if (allSaved) {
      await store.markCompleted(
        p.entry,
        {
          sha256: primarySha,
          fileSize: verification?.fileSize || 0,
          verification,
          files: p.files.map((f) => f.name),
        },
        { persist: false }
      );
    } else {
      await store.markFailed(
        p.entry,
        {
          status: "failed",
          error: postErrors.get(p.ex.shortcode) || "Download or verification failed",
        },
        { persist: false }
      );
    }

    const stored = store.state.posts[p.ex.shortcode];
    postRecords.push({
      archive_id: p.entry.archive_id || null,
      account: p.entry.account || null,
      saved_at_raw: p.entry.saved_at_raw || null,
      folder: p.folder,
      author: p.ex.owner,
      shortcode: p.ex.shortcode,
      url: p.entry.url,
      taken_at: p.ex.takenAt,
      date: dateStr(p.ex.takenAt),
      kind: p.ex.kind,
      caption: p.ex.caption,
      files: p.files.map((f) => f.name),
      sha256: primarySha,
      verification,
      timings: primaryVideoItem?.timings || null,
      available_renditions: availableRenditions.map((r) => ({
        source: r.source,
        width: r.width,
        height: r.height,
        bandwidth: r.bandwidth,
        codecs: r.codecs,
        fps: r.fps,
        mime: r.mime,
      })),
      retry_count: stored?.retryCount || 0,
      status: allSaved ? "completed" : "failed",
    });
  }
  if (!useDirectHost || failed > 0 || postErrors.size > 0) await store.save();
  const storeMs = +(performance.now() - tStore0).toFixed(2);

  if (posts.length) {
    await addGallery(
      sink,
      "you",
      "URL list (PoC)",
      posts.map((p) => galleryItem(p.ex, p.files.map((f) => `${p.folder}/${f.name}`), saved, p.entry.url))
    );
  }
  const effectiveMbS = mediaTransferMs > 0 ? +((totalBytes / (1024 * 1024)) / (mediaTransferMs / 1000)).toFixed(3) : 0;
  await sink.add(
    "index.json",
    textEncoder.encode(
      JSON.stringify(
        {
          type: "url_list",
          exported_at: stamp,
          discovery_concurrency: discoveryConcurrency,
          download_concurrency: downloadConcurrency,
          discovery_counters: counters,
          discovery_telemetry: telemetry,
          timings: {
            discovery_ms: discoveryMs,
            media_transfer_ms: mediaTransferMs,
            store_ms: storeMs,
            total_before_zip_ms: +(performance.now() - tTotal0).toFixed(2),
            total_bytes: totalBytes,
            effective_mb_s: effectiveMbS,
          },
          skipped_completed_count: skipped,
          requested_count: entries.length + invalid.length,
          completed_count: postRecords.filter((r) => r.status === "completed").length,
          failed_count: postRecords.filter((r) => r.status !== "completed").length + failures.length + invalid.length,
          posts: postRecords,
          failures: [...failures, ...invalid.map((inv) => ({ url: inv.url, status: "invalid", error: inv.error }))],
        },
        null,
        2
      )
    )
  );

  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
  await sink.finish(`${exportBase}.zip`, {
    posts: postRecords.length,
    files: total,
    failed: failed + failures.length + invalid.length,
  });
}

async function exportDualCodecValidation(job) {
  const { jobId } = job;
  const { entries, invalid } = parseUrlListInput(job.options?.urlList || "", { allowBareShortcodes: true });
  if (!entries.length) {
    throw new IGError("Paste at least one Instagram Reel URL or shortcode.", 0);
  }

  const stamp = nowStamp();
  const exportBase = `Codec_Test_${stamp}`;
  const sink = makeSink(job, "dual_codec_validation", "", exportBase);

  progress(jobId, "enumerating", 0, entries.length, `Discovering ${entries.length} Reel(s) for dual-codec validation…`);
  const { resolved, failures } = await resolveUrlList(entries, {
    concurrency: 3,
    cache: new Map(),
    shortcodeToIdFn: shortcodeToMediaId,
    getMediaInfoFn: getMediaInfo,
    extractFn: extractMedia,
    onProgress: (done, total, code) => progress(jobId, "enumerating", done, total, `Resolved ${done}/${total}: ${code}`),
  });

  const pairs = [];
  const skipped = [];
  for (const { entry, ex } of resolved) {
    const primaryVideo = ex.media?.find((m) => m.isVideo);
    const pick = selectDualCodecPair(primaryVideo);
    if (!pick.ok) {
      skipped.push({ shortcode: entry.shortcode, url: entry.url, reason: pick.reason });
      continue;
    }
    const { width, height, progressive, dashVideo, dashAudio } = pick.pair;
    const base = entry.shortcode;
    const h264Path = `${base}/${base}_H264.mp4`;
    const vp9Path = `${base}/${base}_VP9.mp4`;

    const h264Item = {
      path: h264Path,
      url: progressive.url,
      isVideo: true,
      progressiveCandidates: [progressive],
      hasAudio: primaryVideo.hasAudio,
      strictQuality: true,
      id: `${base}_h264`,
      time: ex.takenAt,
    };
    const vp9Item = {
      path: vp9Path,
      url: dashVideo.url,
      isVideo: true,
      dash: { video: dashVideo.url, audio: dashAudio?.url || null, height: dashVideo.height },
      progressiveCandidates: [],
      hasAudio: primaryVideo.hasAudio,
      strictQuality: true,
      id: `${base}_vp9`,
      time: ex.takenAt,
    };
    pairs.push({ entry, ex, pair: pick.pair, width, height, h264Item, vp9Item });
  }

  const queue = [];
  for (const p of pairs) queue.push(p.vp9Item, p.h264Item);
  const { failed, total, saved, postErrors } = queue.length
    ? await fetchQueue(job, queue, "codec streams", sink)
    : { failed: 0, total: 0, saved: new Set(), postErrors: new Map() };

  const manifestPairs = pairs.map((p) => {
    const h264Ok = saved.has(p.h264Item.path);
    const vp9Ok = saved.has(p.vp9Item.path);
    const hv = p.h264Item.verified || null;
    const vv = p.vp9Item.verified || null;
    return {
      shortcode: p.entry.shortcode,
      url: p.entry.url,
      target_resolution: `${p.width}x${p.height}`,
      status: h264Ok && vp9Ok ? "completed" : "failed",
      h264: {
        file: p.h264Item.path,
        ok: h264Ok,
        sha256: p.h264Item.sha256 || null,
        source_bandwidth_bps: p.pair.progressive.bandwidth || 0,
        verified: hv,
        error: h264Ok ? null : (postErrors.get(p.h264Item.id) || "Download or verification failed"),
      },
      vp9: {
        file: p.vp9Item.path,
        ok: vp9Ok,
        sha256: p.vp9Item.sha256 || null,
        source_bandwidth_bps: p.pair.dashVideo.bandwidth || 0,
        source_fps: p.pair.dashVideo.fps || 0,
        source_codecs: p.pair.dashVideo.codecs || "",
        audio_bandwidth_bps: p.pair.dashAudio?.bandwidth || 0,
        audio_codecs: p.pair.dashAudio?.codecs || "",
        verified: vv,
        error: vp9Ok ? null : (postErrors.get(p.vp9Item.id) || "Download or verification failed"),
      },
    };
  });

  await sink.add(
    "manifest.json",
    textEncoder.encode(
      JSON.stringify(
        {
          type: "dual_codec_validation",
          exported_at: stamp,
          requested_count: entries.length + invalid.length,
          completed_pairs: manifestPairs.filter((p) => p.status === "completed").length,
          failed_pairs: manifestPairs.filter((p) => p.status !== "completed").length,
          skipped_count: skipped.length,
          pairs: manifestPairs,
          skipped,
          failures: [...failures, ...invalid.map((inv) => ({ url: inv.url, status: "invalid", error: inv.error }))],
        },
        null,
        2
      )
    )
  );

  progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging validation ZIP…");
  await sink.finish(`${exportBase}.zip`, {
    posts: manifestPairs.length,
    files: total,
    failed: failed + failures.length + invalid.length,
  });
}

/* ===== finalize ===== */

// Without a type Chrome sniffs the blob and may swap the extension (.zip → .txt).
const MIME = {
  zip: "application/zip", jpg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4",
  json: "application/json", txt: "text/plain", html: "text/html",
};

// `remember` ({ key, ids }) is stored once the download is accepted, for "only new".
function finishBlob(job, bytesOrParts, filename, summary, remember = null) {
  if (lastBlobUrl) {
    URL.revokeObjectURL(lastBlobUrl);
    lastBlobUrl = null;
  }
  const type = MIME[filename.split(".").pop()] || "application/octet-stream";
  const parts = Array.isArray(bytesOrParts) ? bytesOrParts : [bytesOrParts];
  const url = URL.createObjectURL(new Blob(parts, { type }));
  lastBlobUrl = url;
  send({ type: "EXPORT_DOWNLOAD_URL", jobId: job.jobId, url, filename, summary, remember });
}

/* ===== dispatch ===== */

async function runExport(job) {
  const { jobId, mode, username } = job;
  job.startedAt = Date.now();
  job.source = { mode, account: username || null, url: username ? `https://www.instagram.com/${username}/` : null, options: { ...job.options, only: undefined } };
  log(jobId, `started: ${mode}${username ? " @" + username : ""}`);
  // When Instagram says "slow down", the popup shows a countdown.
  setWaitReporter((until) => send({ type: "EXPORT_PROGRESS", jobId, phase: "waiting", until }));
  try {
    // A single post, or the one highlight open in the tab, carries its own
    // owner — no profile lookup needed.
    if (mode === "post") {
      await exportSinglePost(job);
      return;
    }
    if (mode === "highlights" && job.options.highlightId) {
      await exportHighlights(job, null);
      return;
    }
    if (mode === "saved") {
      await exportSaved(job);
      return;
    }
    if (mode === "urlList") {
      await exportUrlList(job);
      return;
    }
    if (mode === "dualCodecValidation") {
      await exportDualCodecValidation(job);
      return;
    }
    if (mode === "archive") {
      await exportArchive(job);
      return;
    }
    if (mode === "myaudience") {
      await exportAudience(job, null);
      return;
    }

    progress(jobId, "resolving", null, null, `Resolving @${username}…`);
    const user = await resolveUser(username);

    if (mode === "profilePic") {
      await exportProfilePic(job, user);
      return;
    }

    // Everything else needs access to the user's content.
    if (!user.can_view) {
      throw new IGError(`@${user.username} is private and you don't follow them.`, 403);
    }

    if (mode === "posts") {
      await exportFolderedZip(job, user, { imagesOnly: false });
    } else if (mode === "images") {
      await exportFolderedZip(job, user, { imagesOnly: true });
    } else if (mode === "audience") {
      await exportAudience(job, user);
    } else if (mode === "tagged") {
      await exportFolderedZip(job, user, { imagesOnly: false, tagged: true });
    } else if (mode === "reels") {
      await exportReels(job, user);
    } else if (mode === "stories") {
      await exportStories(job, user);
    } else if (mode === "highlights") {
      await exportHighlights(job, user);
    } else {
      throw new IGError(`Unknown export mode: ${mode}`, 0);
    }
  } catch (err) {
    send({
      type: "EXPORT_ERROR",
      jobId,
      error: err?.message || "Export failed.",
      status: err?.status ?? null,
    });
  } finally {
    setWaitReporter(null);
  }
}

/* ===== chat archive ===== */

// Captured chats (already normalized by bridge.js) become one ZIP laid out
// like Instagram's own data download: per chat a message_1.json, a readable
// chat.txt and its photos, videos and voice notes, with the JSON pointing at
// the local copies. Media links expire, so they're fetched right away. One
// chat: index.html is its offline page. Several: index.html lists them and
// each gets a page in chats/.
async function runChatExport(job) {
  const { jobId, chats, options = {} } = job;
  job.startedAt = job.startedAt || Date.now();
  job.source = {
    chats: chats.map((c) => ({
      title: c.title || "",
      thread_id: c._kept?.thread_id || null,
      people: c._kept?.users || (c.participants || []).map((p) => ({ full_name: p.name })),
      messages: c.messages.length,
      first: c.messages.length ? new Date(c.messages[c.messages.length - 1].timestamp_ms).toISOString() : null,
      last: c.messages.length ? new Date(c.messages[0].timestamp_ms).toISOString() : null,
    })),
  };
  log(jobId, `started: ${chats.length} chat${chats.length === 1 ? "" : "s"}`);
  try {
    const title = chats.length > 1 ? `${chats.length}_chats` : sanitize(chats[0].title || "");
    const name = `${title === "untitled" ? "thread" : title}_${nowStamp()}`;
    const sink = makeSink({ ...job, options }, `chats/${name}`);
    // Voice notes get a waveform for the page's player as they're saved.
    const waves = {};
    const add = sink.add;
    sink.add = async (path, bytes, time) => {
      if (/\/audio\/[^/]+$/.test(path)) waves[path] = await waveform(bytes).catch(() => null);
      return add(path, bytes, time);
    };
    const plan = [];
    for (const chat of chats) {
      const folder = chatFolder(chat);
      if (options.media !== false) {
        for (const item of planMedia(chat)) plan.push({ ...item, path: `${folder}/${item.path}` });
      }
    }
    let failed = 0;
    if (plan.length) {
      const got = await fetchQueue(job, plan, "photos, videos and voice notes", sink);
      failed = got.failed;
      // Failed downloads keep Instagram's (expiring) link.
      for (const item of plan) {
        if (got.saved.has(item.path)) for (const ref of item.refs) ref.uri = item.path;
      }
    }

    progress(jobId, "zipping", null, null, sink.folder ? "Finishing…" : "Packaging ZIP…");
    const pages = [];
    chats.forEach((chat, i) => {
      const folder = chatFolder(chat);
      pages.push(
        { path: `${folder}/message_1.json`, bytes: textEncoder.encode(chatJson(chat, { instagramEncoding: !!options.instagramEncoding })) },
        { path: `${folder}/chat.txt`, bytes: textEncoder.encode(chatText(chat, { folder })) },
        { path: `${folder}/chat.md`, bytes: textEncoder.encode(chatMarkdown(chat, { folder })) }
      );
      if (chats.length > 1) pages.push({ path: `chats/${pad(i + 1, 3)}.html`, bytes: textEncoder.encode(chatPage(chat, { base: "../", back: "../index.html", waves })) });
    });
    // Open index.html to read offline; media loads from the folders beside it.
    pages.unshift({ path: "index.html", bytes: textEncoder.encode(chats.length > 1 ? inboxPage(chats) : chatPage(chats[0], { waves })) });
    for (const page of pages) await sink.add(page.path, page.bytes);

    const messages = chats.reduce((n, c) => n + c.messages.length, 0);
    await sink.finish(`${name}.zip`, { chats: chats.length, messages, media: plan.length, failed });
  } catch (err) {
    send({ type: "EXPORT_ERROR", jobId, error: err?.message || "Couldn't build the chat export." });
  }
}

/* ===== "Check Instagram" ===== */

// One small request per feature against a public account that always has
// posts, reels and highlights, so a failure points at Instagram, not the
// account being exported.
const CANARY = "instagram";

async function runCheck(jobId) {
  const report = (key, label, state, detail) => send({ type: "CHECK_PROGRESS", jobId, key, label, state, detail });
  setWaitReporter((until) => send({ type: "CHECK_PROGRESS", jobId, waiting: until }));

  const ctx = {};
  const steps = [
    ["search", "Find accounts", async () => {
      ctx.user = await resolveUser(CANARY);
      return "account search and profile info work";
    }],
    ["posts", "Posts", async () => {
      let n = 0;
      await paginateFeed(CANARY, (items) => {
        n = items.length;
        ctx.pk = items.find((i) => i.pk)?.pk;
        return true;
      });
      if (!n) throw new IGError("Instagram returned no posts.", 0);
      return `${n} posts on the first page`;
    }],
    ["post", "Single posts", async () => {
      if (!ctx.pk) throw new IGError("Skipped: needs the posts check.", 0);
      await getMediaInfo(String(ctx.pk).split("_")[0]);
      return "post details load";
    }],
    ["reels", "Reels", async () => {
      let n = 0;
      await paginateReels(ctx.user.id, (items) => {
        n = items.length;
        return true;
      });
      if (!n) throw new IGError("Instagram returned no reels.", 0);
      return "reels tab and reel details load";
    }],
    ["stories", "Stories", async () => {
      const { items } = await getReel(ctx.user.id);
      return items.length ? `${items.length} active stories` : "works (no active stories right now)";
    }],
    ["highlights", "Highlights", async () => {
      const tray = await getHighlightsTray(ctx.user.id);
      if (!tray.length) throw new IGError("Instagram returned no highlights.", 0);
      const { items } = await getReel(`highlight:${tray[0].id}`);
      if (!items.length) throw new IGError("A highlight came back empty.", 0);
      return `${tray.length} highlights`;
    }],
  ];

  for (const [key, label, fn] of steps) {
    if (key !== "search" && !ctx.user) {
      report(key, label, "fail", "Skipped: needs account search");
      continue;
    }
    report(key, label, "running");
    try {
      report(key, label, "ok", await fn());
    } catch (err) {
      report(key, label, "fail", err?.message || String(err));
    }
  }
  setWaitReporter(null);
  send({ type: "CHECK_DONE", jobId, idSources: { ...idSources } });
}
