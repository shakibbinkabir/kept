// src/resumable_fetch.js
//
// Small, reusable HTTP Range-resumable download helper for Kept.
// Preserves partial bytes across network drops, pauses, and sleep/wake cycles.

export const DOWNLOAD_STATES = {
  DOWNLOADING: "downloading",
  PAUSED: "paused",
  WAITING_TO_RESUME: "waiting_to_resume",
  RESUMING: "resuming",
  COMPLETED: "completed",
  FAILED: "failed",
};

function concatChunks(chunks) {
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function parseContentRangeTotal(header) {
  if (!header) return 0;
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(header);
  return m ? Number(m[1]) : 0;
}

/**
 * Download `url` with validated HTTP Range resumption.
 * Never restarts a partial buffer from zero when the server supports Range (206).
 * Falls back cleanly to a full download when the server responds 200 without Range support.
 */
export async function fetchWithRangeResume(
  url,
  {
    fetchFn = fetch,
    existingBytes = null,
    expectedTotalBytes = 0,
    maxRetries = 3,
    retryDelayMs = 200,
    controller = null,
    onState = null,
    onProgress = null,
  } = {}
) {
  const chunks = [];
  let downloadedBytes = 0;
  let totalBytes = Number(expectedTotalBytes) || 0;
  let supportsRange = null;
  let resumed = false;

  if (existingBytes && existingBytes.byteLength > 0) {
    const u8 = existingBytes instanceof Uint8Array ? existingBytes : new Uint8Array(existingBytes);
    if (totalBytes > 0 && u8.byteLength === totalBytes) {
      onState?.({ state: DOWNLOAD_STATES.COMPLETED, downloadedBytes: u8.byteLength, totalBytes, supportsRange: null });
      return {
        bytes: u8,
        downloadedBytes: u8.byteLength,
        totalBytes,
        supportsRange: null,
        resumed: false,
        skippedCompleted: true,
        state: DOWNLOAD_STATES.COMPLETED,
      };
    }
    chunks.push(u8);
    downloadedBytes = u8.byteLength;
  }

  let attempts = 0;
  while (true) {
    if (controller?.cancelled) {
      return {
        bytes: concatChunks(chunks),
        downloadedBytes,
        totalBytes,
        supportsRange,
        resumed,
        skippedCompleted: false,
        state: DOWNLOAD_STATES.PAUSED,
        cancelled: true,
      };
    }
    if (controller?.paused) {
      onState?.({ state: DOWNLOAD_STATES.PAUSED, downloadedBytes, totalBytes, supportsRange });
      await controller.waitIfPaused();
      if (controller.cancelled) continue;
      onState?.({ state: DOWNLOAD_STATES.RESUMING, downloadedBytes, totalBytes, supportsRange });
    }

    const headers = {};
    const tryingRange = downloadedBytes > 0;
    if (tryingRange) {
      headers.Range = `bytes=${downloadedBytes}-`;
      onState?.({ state: DOWNLOAD_STATES.RESUMING, downloadedBytes, totalBytes, supportsRange });
    } else {
      onState?.({ state: DOWNLOAD_STATES.DOWNLOADING, downloadedBytes, totalBytes, supportsRange });
    }

    try {
      const res = await fetchFn(url, { headers });
      if (!res.ok && res.status !== 206) {
        if (res.status === 416 && totalBytes > 0 && downloadedBytes === totalBytes) {
          onState?.({ state: DOWNLOAD_STATES.COMPLETED, downloadedBytes, totalBytes, supportsRange: true });
          return {
            bytes: concatChunks(chunks),
            downloadedBytes,
            totalBytes,
            supportsRange: true,
            resumed: true,
            skippedCompleted: false,
            state: DOWNLOAD_STATES.COMPLETED,
          };
        }
        throw new Error(`HTTP ${res.status}`);
      }

      if (tryingRange && res.status === 206) {
        supportsRange = true;
        resumed = true;
        const crTotal = parseContentRangeTotal(res.headers?.get?.("content-range") || "");
        if (crTotal > 0) totalBytes = crTotal;
      } else if (tryingRange && res.status === 200) {
        // Server does not support Range requests: discard partial buffer and restart cleanly.
        supportsRange = false;
        chunks.length = 0;
        downloadedBytes = 0;
        const cl = Number(res.headers?.get?.("content-length") || 0);
        if (cl > 0) totalBytes = cl;
        onState?.({
          state: DOWNLOAD_STATES.DOWNLOADING,
          downloadedBytes: 0,
          totalBytes,
          supportsRange: false,
          note: "Source does not support HTTP Range resumption; retrying full download.",
        });
      } else {
        const cl = Number(res.headers?.get?.("content-length") || 0);
        if (cl > 0) totalBytes = cl;
        const ar = (res.headers?.get?.("accept-ranges") || "").toLowerCase();
        if (ar === "bytes") supportsRange = true;
        else if (ar === "none") supportsRange = false;
      }

      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > 0) {
        chunks.push(buf);
        downloadedBytes += buf.byteLength;
      }
      onProgress?.({ downloadedBytes, totalBytes, supportsRange });

      if (totalBytes > 0 && downloadedBytes !== totalBytes) {
        throw new Error(`Incomplete download: got ${downloadedBytes} of ${totalBytes} bytes`);
      }

      const finalBytes = concatChunks(chunks);
      onState?.({ state: DOWNLOAD_STATES.COMPLETED, downloadedBytes: finalBytes.byteLength, totalBytes: totalBytes || finalBytes.byteLength, supportsRange });
      return {
        bytes: finalBytes,
        downloadedBytes: finalBytes.byteLength,
        totalBytes: totalBytes || finalBytes.byteLength,
        supportsRange,
        resumed,
        skippedCompleted: false,
        state: DOWNLOAD_STATES.COMPLETED,
      };
    } catch (err) {
      attempts++;
      const partial = concatChunks(chunks);
      if (attempts > maxRetries) {
        onState?.({ state: DOWNLOAD_STATES.FAILED, downloadedBytes, totalBytes, supportsRange, error: err?.message || String(err) });
        return {
          bytes: partial,
          downloadedBytes,
          totalBytes,
          supportsRange,
          resumed,
          skippedCompleted: false,
          state: DOWNLOAD_STATES.FAILED,
          error: err?.message || String(err),
        };
      }
      onState?.({
        state: DOWNLOAD_STATES.WAITING_TO_RESUME,
        downloadedBytes,
        totalBytes,
        supportsRange,
        error: err?.message || String(err),
      });
      if (retryDelayMs > 0) {
        await new Promise((r) => setTimeout(r, retryDelayMs * attempts));
      }
    }
  }
}
