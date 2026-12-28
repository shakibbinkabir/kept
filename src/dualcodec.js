// src/dualcodec.js
//
// Isolated validation-only helper for selecting matching-resolution
// Progressive (H.264) and DASH (VP9 + audio) pairs on the same Reel.
// Does NOT modify production rendition-selection logic.

/**
 * Given an extracted video media item from extractMedia(), find the highest
 * matching resolution where BOTH a progressive stream and a DASH VP9 stream
 * (plus DASH audio when hasAudio !== false) are available.
 */
export function selectDualCodecPair(mediaItem) {
  if (!mediaItem || !mediaItem.isVideo) {
    return { ok: false, reason: "Not a video media item" };
  }

  const progs = Array.isArray(mediaItem.progressiveCandidates) ? mediaItem.progressiveCandidates : [];
  const all = Array.isArray(mediaItem.availableRenditions) ? mediaItem.availableRenditions : [];
  const dashVideos = all.filter(
    (r) => r.source === "dash" && String(r.mime || "").startsWith("video/") && /vp0?9/i.test(String(r.codecs || ""))
  );
  const dashAudios = all
    .filter((r) => r.source === "dash" && String(r.mime || "").startsWith("audio/"))
    .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
  const bestAudio = dashAudios[0] || null;

  if (!progs.length) return { ok: false, reason: "No progressive H.264 candidate available" };
  if (!dashVideos.length) return { ok: false, reason: "No DASH VP9 candidate available" };
  if (mediaItem.hasAudio !== false && !bestAudio?.url) {
    return { ok: false, reason: "No DASH audio stream available for VP9 muxing" };
  }

  // Find all resolutions present in BOTH progressive and DASH VP9
  const matches = [];
  for (const p of progs) {
    if (!p.width || !p.height || !p.url) continue;
    const vp9AtRes = dashVideos
      .filter((d) => d.width === p.width && d.height === p.height && d.url)
      .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    if (vp9AtRes.length) {
      matches.push({
        width: p.width,
        height: p.height,
        progressive: p,
        dashVideo: vp9AtRes[0],
        dashAudio: bestAudio,
      });
    }
  }

  if (!matches.length) {
    return { ok: false, reason: "No matching resolution between progressive and DASH VP9" };
  }

  // Pick highest matching resolution, then highest progressive+DASH bitrate
  matches.sort((a, b) => (b.height * b.width) - (a.height * a.width) || (b.dashVideo.bandwidth || 0) - (a.dashVideo.bandwidth || 0));
  return { ok: true, pair: matches[0] };
}
