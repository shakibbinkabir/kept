// src/host_client.js
//
// Client for Kept's local Direct-to-Disk & SQLite Job Host (127.0.0.1:8765).
// Also provides storage estimation from rendition metadata (never downloading
// full files merely to estimate size).

export const DEFAULT_HOST_URL = "http://127.0.0.1:8765";

export function estimateMediaBytes(rendition, durationSec = 0) {
  if (!rendition) return 0;
  if (Number(rendition.expected_size) > 0) return Number(rendition.expected_size);
  const bw = Number(rendition.bandwidth || rendition.source_bandwidth_bps || 0);
  const audioBw = Number(rendition.audioBandwidth || rendition.audio_bandwidth_bps || 0);
  const dur = Number(durationSec || rendition.durationSec || 0);
  if (bw > 0 && dur > 0) {
    return Math.round(((bw + audioBw) * dur) / 8);
  }
  return 0;
}

export async function checkHostHealth(hostUrl = DEFAULT_HOST_URL, fetchFn = fetch) {
  try {
    const res = await fetchFn(`${hostUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return { ok: false };
    return await res.json();
  } catch {
    return { ok: false };
  }
}

export async function registerJobWithHost(payload, hostUrl = DEFAULT_HOST_URL, fetchFn = fetch) {
  const res = await fetchFn(`${hostUrl}/jobs/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Host register failed: ${res.status}`);
  return res.json();
}

export async function writeFileToHost(
  itemKey,
  bytes,
  { expectedSha256 = "", offset = 0, final = true, hostUrl = DEFAULT_HOST_URL, fetchFn = fetch } = {}
) {
  const res = await fetchFn(`${hostUrl}/write`, {
    method: "POST",
    headers: {
      "X-Item-Key": encodeURIComponent(itemKey),
      "X-Expected-Sha256": expectedSha256 || "",
      "X-Offset": String(offset),
      "X-Final": final ? "true" : "false",
    },
    body: bytes,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Host write failed (${res.status}): ${text}`);
  }
  return res.json();
}

export async function markItemFailedOnHost(itemKey, error, hostUrl = DEFAULT_HOST_URL, fetchFn = fetch) {
  await fetchFn(`${hostUrl}/items/fail`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item_key: itemKey, error: String(error || "failed") }),
  }).catch(() => {});
}

export async function setHostJobStatus(jobId, status, hostUrl = DEFAULT_HOST_URL, fetchFn = fetch) {
  await fetchFn(`${hostUrl}/jobs/status`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job_id: jobId, status }),
  }).catch(() => {});
}

export async function fetchDashboard(hostUrl = DEFAULT_HOST_URL, fetchFn = fetch) {
  const res = await fetchFn(`${hostUrl}/dashboard`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`Dashboard error: ${res.status}`);
  return res.json();
}

export async function requestOptionalZip(payload, hostUrl = DEFAULT_HOST_URL, fetchFn = fetch) {
  const res = await fetchFn(`${hostUrl}/zip`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Optional ZIP failed: ${res.status}`);
  return res.json();
}

export async function fetchLedger(
  { accountId = "", status = "", q = "", page = 1, pageSize = 50 } = {},
  hostUrl = DEFAULT_HOST_URL,
  fetchFn = fetch
) {
  const params = new URLSearchParams({
    account_id: accountId,
    status,
    q,
    page: String(page),
    page_size: String(pageSize),
  });
  const res = await fetchFn(`${hostUrl}/ledger?${params.toString()}`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`Ledger error: ${res.status}`);
  return res.json();
}

export async function estimateSelectionOnHost(payload, hostUrl = DEFAULT_HOST_URL, fetchFn = fetch) {
  const res = await fetchFn(`${hostUrl}/estimate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Estimate error: ${res.status}`);
  return res.json();
}

/**
 * Filter entries in their original persistent manifest order by:
 *   - startSeq / endSeq (1-based inclusive sequence numbers)
 *   - selectedShortcodes (array or comma/whitespace-separated string)
 *   - retryFailedOnly (only items whose status in `statusMap` is 'failed' or 'interrupted')
 */
export function filterManualSelection(
  entries,
  { startSeq = null, endSeq = null, selectedShortcodes = null, retryFailedOnly = false, statusMap = null } = {}
) {
  const numbered = entries.map((e, i) => ({ ...e, seq_num: e.seq_num || i + 1 }));
  const start = Number(startSeq) > 0 ? Number(startSeq) : 1;
  const end = Number(endSeq) > 0 ? Number(endSeq) : numbered.length;

  let codeSet = null;
  if (Array.isArray(selectedShortcodes) && selectedShortcodes.length) {
    codeSet = new Set(selectedShortcodes.map((s) => String(s).trim()).filter(Boolean));
  } else if (typeof selectedShortcodes === "string" && selectedShortcodes.trim()) {
    codeSet = new Set(selectedShortcodes.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean));
  }

  return numbered.filter((e) => {
    if (e.seq_num < start || e.seq_num > end) return false;
    if (codeSet && !codeSet.has(e.shortcode)) return false;
    if (retryFailedOnly && statusMap) {
      const st = statusMap.get(e.shortcode);
      if (st !== "failed" && st !== "interrupted") return false;
    }
    return true;
  });
}
