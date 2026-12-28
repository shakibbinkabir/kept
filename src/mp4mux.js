// src/mp4mux.js
//
// Instagram keeps its best video as two separate fragmented MP4 files (DASH):
// one video-only, one audio-only. muxDash() joins them into a single MP4 with
// both tracks, without re-encoding: the audio track becomes track 2, the two
// movie headers are merged, and the fragments are interleaved by time.
// Pure; test/mp4mux.test.mjs checks it.

const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b, o) => Number((BigInt(u32(b, o)) << 32n) | BigInt(u32(b, o + 4)));
const put32 = (b, o, v) => { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; };
const put64 = (b, o, v) => { put32(b, o, Math.floor(v / 2 ** 32)); put32(b, o + 4, v >>> 0); };

/** The boxes between start and end: [{ type, start, size, head }]. */
export function boxes(b, start = 0, end = b.length) {
  const out = [];
  for (let o = start; o + 8 <= end; ) {
    let size = u32(b, o);
    let head = 8;
    if (size === 1) { size = u64(b, o + 8); head = 16; }
    else if (size === 0) size = end - o;
    if (size < head || o + size > end) break;
    out.push({ type: String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]), start: o, size, head });
    o += size;
  }
  return out;
}
const kids = (b, box) => boxes(b, box.start + box.head, box.start + box.size);
const kid = (b, box, type) => kids(b, box).find((x) => x.type === type);
const copy = (b, box) => b.slice(box.start, box.start + box.size);
const whole = (b) => ({ start: 0, size: b.length, head: 8 });

function wrap(type, parts) {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  put32(out, 0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function parse(b) {
  const top = boxes(b);
  const ftyp = top.find((x) => x.type === "ftyp");
  const moov = top.find((x) => x.type === "moov");
  if (!moov) throw new Error("Not an MP4 file.");
  const trak = kid(b, moov, "trak");
  const mvex = kid(b, moov, "mvex");
  const mdhd = kid(b, kid(b, trak, "mdia"), "mdhd");
  const timescale = u32(b, mdhd.start + 8 + (b[mdhd.start + 8] === 1 ? 20 : 12)) || 1;
  const frags = [];
  // The file's length in seconds, from its segment index (sidx).
  let duration = 0;
  for (const sidx of top.filter((x) => x.type === "sidx")) {
    const o = sidx.start + 8;
    const scale = u32(b, o + 8) || 1;
    const p = o + (b[o] === 1 ? 32 : 24); // entries start after the reference count
    const count = (b[p - 2] << 8) | b[p - 1];
    let sum = 0;
    for (let i = 0; i < count; i++) sum += u32(b, p + i * 12 + 4);
    duration = Math.max(duration, sum / scale);
  }
  top.forEach((box, i) => {
    const next = top[i + 1];
    if (box.type !== "moof" || next?.type !== "mdat") return;
    const traf = kid(b, box, "traf");
    const tfdt = traf && kid(b, traf, "tfdt");
    const t = !tfdt ? 0 : b[tfdt.start + 8] === 1 ? u64(b, tfdt.start + 12) : u32(b, tfdt.start + 12);
    frags.push({ moof: copy(b, box), mdat: copy(b, next), time: t / timescale });
  });
  return {
    ftyp: ftyp && copy(b, ftyp),
    mvhd: copy(b, kid(b, moov, "mvhd")),
    trak: copy(b, trak),
    trex: mvex && kid(b, mvex, "trex") && copy(b, kid(b, mvex, "trex")),
    mehd: mvex && kid(b, mvex, "mehd") && copy(b, kid(b, mvex, "mehd")),
    frags,
    duration,
  };
}

function setTrack(t, id) {
  const tkhd = kid(t.trak, whole(t.trak), "tkhd");
  put32(t.trak, tkhd.start + 8 + (t.trak[tkhd.start + 8] === 1 ? 20 : 12), id);
  if (t.trex) put32(t.trex, 12, id);
  for (const f of t.frags) {
    const tfhd = kid(f.moof, kid(f.moof, whole(f.moof), "traf"), "tfhd");
    put32(f.moof, tfhd.start + 12, id);
  }
}

/** Join a video-only and an audio-only fragmented MP4 into one file. */
export function muxDash(video, audio) {
  const v = parse(video);
  const a = parse(audio);
  if (!v.trex || !a.trex || !v.frags.length || !a.frags.length) throw new Error("Not a fragmented MP4 pair.");
  setTrack(v, 1);
  setTrack(a, 2);
  const mvhd = v.mvhd.slice();
  const v1 = mvhd[8] === 1;
  put32(mvhd, 8 + (v1 ? 108 : 96), 3); // next_track_ID
  // The whole length, so players show the right duration and can seek:
  // in the movie header and a movie-extends header (mehd).
  const scale = u32(mvhd, 8 + (v1 ? 20 : 12)) || 1000;
  const length = Math.round(Math.max(v.duration, a.duration) * scale);
  if (length) v1 ? put64(mvhd, 8 + 24, length) : put32(mvhd, 8 + 16, Math.min(length, 0xffffffff));
  const mehd = length ? wrap("mehd", [Uint8Array.of(1, 0, 0, 0), new Uint8Array(8)]) : v.mehd;
  if (length) put64(mehd, 12, length);
  const moov = wrap("moov", [mvhd, v.trak, a.trak, wrap("mvex", [...(mehd ? [mehd] : []), v.trex, a.trex])]);
  const frags = [...v.frags, ...a.frags].sort((x, y) => x.time - y.time);
  const parts = [v.ftyp || a.ftyp, moov].filter(Boolean);
  let offset = parts.reduce((n, p) => n + p.length, 0);
  frags.forEach((f, i) => {
    put32(f.moof, kid(f.moof, whole(f.moof), "mfhd").start + 12, i + 1); // sequence number
    const tfhd = kid(f.moof, kid(f.moof, whole(f.moof), "traf"), "tfhd");
    if (f.moof[tfhd.start + 11] & 1) put64(f.moof, tfhd.start + 16, offset); // absolute base offset → this moof
    parts.push(f.moof, f.mdat);
    offset += f.moof.length + f.mdat.length;
  });
  const out = new Uint8Array(offset);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/**
 * Inspect top-level MP4 structure and track handler types (`vide` / `soun`).
 * Pure JS, zero re-encoding.
 */
export function inspectMp4Tracks(b) {
  if (!(b instanceof Uint8Array) || b.length < 16) {
    return { valid: false, hasVideo: false, hasAudio: false, isFragmented: false, trackCount: 0 };
  }
  const top = boxes(b);
  if (!top.length) {
    return { valid: false, hasVideo: false, hasAudio: false, isFragmented: false, trackCount: 0 };
  }
  const covered = top.reduce((s, x) => s + x.size, 0);
  if (covered !== b.length) {
    return { valid: false, hasVideo: false, hasAudio: false, isFragmented: false, trackCount: 0 };
  }
  const ftyp = top.find((x) => x.type === "ftyp");
  const moov = top.find((x) => x.type === "moov");
  const mdat = top.find((x) => x.type === "mdat" && x.size > x.head);
  if (!ftyp || !moov || !mdat) {
    return { valid: false, hasVideo: false, hasAudio: false, isFragmented: false, trackCount: 0 };
  }

  const moovKids = kids(b, moov);
  const mvhd = moovKids.find((x) => x.type === "mvhd");
  let movieDurationSec = 0;
  if (mvhd && mvhd.start + 28 <= b.length) {
    const v1 = b[mvhd.start + 8] === 1;
    const scale = u32(b, mvhd.start + 8 + (v1 ? 20 : 12));
    const dur = v1 ? (mvhd.start + 36 <= b.length ? u32(b, mvhd.start + 32) : 0) : u32(b, mvhd.start + 24);
    if (scale > 0 && dur > 0) movieDurationSec = +(dur / scale).toFixed(3);
  }

  const traks = moovKids.filter((x) => x.type === "trak");
  let hasVideo = false;
  let hasAudio = false;
  let width = 0;
  let height = 0;
  let videoCodec = "";
  let audioCodec = "";
  let videoDurationSec = 0;
  let audioDurationSec = 0;
  let fps = 0;

  for (const trak of traks) {
    const mdia = kid(b, trak, "mdia");
    const hdlr = mdia && kid(b, mdia, "hdlr");
    if (!hdlr || hdlr.start + 20 > b.length) continue;
    const htype = String.fromCharCode(b[hdlr.start + 16], b[hdlr.start + 17], b[hdlr.start + 18], b[hdlr.start + 19]);

    const mdhd = kid(b, mdia, "mdhd");
    let trackDurSec = 0;
    if (mdhd && mdhd.start + 28 <= b.length) {
      const v1 = b[mdhd.start + 8] === 1;
      const scale = u32(b, mdhd.start + 8 + (v1 ? 20 : 12));
      const dur = v1 ? (mdhd.start + 36 <= b.length ? u32(b, mdhd.start + 32) : 0) : u32(b, mdhd.start + 24);
      if (scale > 0 && dur > 0) trackDurSec = +(dur / scale).toFixed(3);
    }

    const minf = kid(b, mdia, "minf");
    const stbl = minf && kid(b, minf, "stbl");
    const stsd = stbl && kid(b, stbl, "stsd");
    let codec4cc = "";
    if (stsd && stsd.start + 24 <= b.length) {
      codec4cc = String.fromCharCode(b[stsd.start + 20], b[stsd.start + 21], b[stsd.start + 22], b[stsd.start + 23]).trim();
    }

    if (htype === "vide") {
      hasVideo = true;
      if (codec4cc) videoCodec = codec4cc;
      if (trackDurSec > 0) videoDurationSec = trackDurSec;
      const tkhd = kid(b, trak, "tkhd");
      if (tkhd) {
        const v1 = b[tkhd.start + 8] === 1;
        const wOff = tkhd.start + 8 + (v1 ? 88 : 76);
        if (wOff + 8 <= b.length) {
          const w = u32(b, wOff) >>> 16;
          const h = u32(b, wOff + 4) >>> 16;
          if (w > 0 && h > 0) {
            width = w;
            height = h;
          }
        }
      }
      const stts = stbl && kid(b, stbl, "stts");
      if (stts && stts.start + 24 <= b.length && trackDurSec > 0) {
        const entryCount = u32(b, stts.start + 12);
        let samples = 0;
        for (let i = 0; i < entryCount && stts.start + 16 + i * 8 + 8 <= stts.end; i++) {
          samples += u32(b, stts.start + 16 + i * 8);
        }
        if (samples > 0) fps = +(samples / trackDurSec).toFixed(3);
      }
    } else if (htype === "soun") {
      hasAudio = true;
      if (codec4cc) audioCodec = codec4cc;
      if (trackDurSec > 0) audioDurationSec = trackDurSec;
    }
  }

  const isFragmented = !!moovKids.find((x) => x.type === "mvex") && !!top.find((x) => x.type === "moof");
  const durationSec = videoDurationSec || movieDurationSec || audioDurationSec || 0;
  const avSyncDeltaSec = videoDurationSec > 0 && audioDurationSec > 0
    ? +(Math.abs(videoDurationSec - audioDurationSec)).toFixed(3)
    : null;

  return {
    valid: true,
    hasVideo,
    hasAudio,
    isFragmented,
    trackCount: traks.length,
    width,
    height,
    videoCodec,
    audioCodec,
    videoDurationSec,
    audioDurationSec,
    durationSec,
    avSyncDeltaSec,
    fps,
    fileSize: b.length,
  };
}

function parseFrameRate(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (s.includes("/")) {
    const [num, den] = s.split("/").map(Number);
    return den > 0 ? +(num / den).toFixed(3) : 0;
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? +n.toFixed(3) : 0;
}

function codecEfficiencyFactor(codecs = "") {
  const c = String(codecs || "").toLowerCase();
  if (c.startsWith("av01")) return { factor: 1.6, rank: 4, family: "av1" };
  if (c.startsWith("vp09") || c.startsWith("vp9")) return { factor: 1.35, rank: 3, family: "vp9" };
  if (c.startsWith("hvc1") || c.startsWith("hev1")) return { factor: 1.35, rank: 3, family: "hevc" };
  if (c.startsWith("avc1") || c.startsWith("avc3")) return { factor: 1.0, rank: 2, family: "h264" };
  return { factor: 1.0, rank: 1, family: "unknown" };
}

export function parseDashReps(manifest) {
  if (!manifest) return [];
  const reps = [];
  const adaptBlocks = [...manifest.matchAll(/<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
  const scan = adaptBlocks.length
    ? adaptBlocks.map(([, aAttrs, body]) => ({
        parentMime: aAttrs.match(/\smimeType="([^"]+)"/)?.[1] || "",
        parentCodecs: aAttrs.match(/\scodecs="([^"]+)"/)?.[1] || "",
        parentFps: aAttrs.match(/\sframeRate="([^"]+)"/)?.[1] || "",
        parentWidth: Number(aAttrs.match(/\swidth="(\d+)"/)?.[1] || 0),
        parentHeight: Number(aAttrs.match(/\sheight="(\d+)"/)?.[1] || 0),
        body,
      }))
    : [{ parentMime: "", parentCodecs: "", parentFps: "", parentWidth: 0, parentHeight: 0, body: manifest }];

  for (const block of scan) {
    for (const [, attrs, body] of block.body.matchAll(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g)) {
      const url = (body.match(/<BaseURL>([^<]+)<\/BaseURL>/)?.[1] || "").replace(/&amp;/g, "&");
      if (!url) continue;
      const mime = attrs.match(/\smimeType="([^"]+)"/)?.[1] || block.parentMime;
      const codecs = attrs.match(/\scodecs="([^"]+)"/)?.[1] || block.parentCodecs;
      const fps = parseFrameRate(attrs.match(/\sframeRate="([^"]+)"/)?.[1] || block.parentFps);
      reps.push({
        id: attrs.match(/\sid="([^"]+)"/)?.[1] || "",
        mime,
        codecs,
        fps,
        height: Number(attrs.match(/\sheight="(\d+)"/)?.[1] || block.parentHeight || 0),
        width: Number(attrs.match(/\swidth="(\d+)"/)?.[1] || block.parentWidth || 0),
        bandwidth: Number(attrs.match(/\sbandwidth="(\d+)"/)?.[1] || 0),
        url,
        source: "dash",
      });
    }
  }
  return reps;
}

/**
 * Rank video renditions for MAXIMUM VISUAL QUALITY (never storage efficiency):
 * 1. Adequate bitrate (reject corrupt/severely starved >=720p streams under 150 kbps when healthy ones exist)
 * 2. Highest genuine resolution (height, then pixel area width*height)
 * 3. Highest frame rate ONLY when both renditions report fps > 0 (never penalize missing frameRate metadata)
 * 4. Highest raw video bitrate (never down-rank higher-bitrate H.264 in favor of lower-bitrate VP9/AV1)
 */
export function rankVideoRenditions(renditions) {
  const valid = renditions.filter((r) => r && r.url);
  if (!valid.length) return [];
  return [...valid].sort((a, b) => {
    const aAdequate = !(a.height >= 720 && a.bandwidth > 0 && a.bandwidth < 150000);
    const bAdequate = !(b.height >= 720 && b.bandwidth > 0 && b.bandwidth < 150000);
    if (aAdequate !== bAdequate) return aAdequate ? -1 : 1;
    if ((b.height || 0) !== (a.height || 0)) return (b.height || 0) - (a.height || 0);
    const aArea = (a.width || 0) * (a.height || 0);
    const bArea = (b.width || 0) * (b.height || 0);
    if (bArea !== aArea) return bArea - aArea;
    if ((a.fps || 0) > 0 && (b.fps || 0) > 0 && b.fps !== a.fps) return b.fps - a.fps;
    if ((b.bandwidth || 0) !== (a.bandwidth || 0)) return (b.bandwidth || 0) - (a.bandwidth || 0);
    return 0;
  });
}

export function bestDashDetailed(manifest, progressiveHeight = 0, progressiveBandwidth = 0) {
  const reps = parseDashReps(manifest);
  if (!reps.length) return null;
  const videos = rankVideoRenditions(reps.filter((r) => r.mime.startsWith("video/")));
  const video = videos[0];
  const audio = reps.filter((r) => r.mime.startsWith("audio/")).sort((x, y) => y.bandwidth - x.bandwidth)[0];
  if (!video) return null;
  const reason = `Selected DASH ${video.width || "?"}x${video.height} (${video.codecs || "unknown codec"}, ${video.bandwidth || 0} bps)`;
  const beatsProgressiveAtSameHeight =
    video.height === progressiveHeight &&
    !!audio?.url &&
    !(progressiveBandwidth > 0 && video.bandwidth > 0 && progressiveBandwidth > video.bandwidth);
  if (video.height > progressiveHeight || beatsProgressiveAtSameHeight) {
    return {
      video: video.url,
      audio: audio?.url || null,
      height: video.height,
      width: video.width,
      bandwidth: video.bandwidth,
      codecs: video.codecs,
      fps: video.fps,
      audioBandwidth: audio?.bandwidth || 0,
      audioCodecs: audio?.codecs || "",
      selectionReason: reason,
    };
  }
  return null;
}

/**
 * From an item's DASH manifest, return the best video + audio pair whenever:
 *   - DASH video strictly beats progressiveHeight, OR
 *   - DASH video equals progressiveHeight AND has a separate audio track.
 */
export function bestDash(manifest, progressiveHeight = 0) {
  const d = bestDashDetailed(manifest, progressiveHeight);
  return d ? { video: d.video, audio: d.audio, height: d.height } : null;
}

/** Return the best DASH video + audio pair regardless of progressiveHeight (fallback when progressive lacks audio). */
export function bestDashFallback(manifest) {
  const reps = parseDashReps(manifest);
  if (!reps.length) return null;
  const video = rankVideoRenditions(reps.filter((r) => r.mime.startsWith("video/")))[0];
  const audio = reps.filter((r) => r.mime.startsWith("audio/")).sort((x, y) => y.bandwidth - x.bandwidth)[0];
  if (!video || !audio?.url) return null;
  return {
    video: video.url,
    audio: audio.url,
    height: video.height,
    width: video.width,
    bandwidth: video.bandwidth,
    codecs: video.codecs,
    fps: video.fps,
    audioBandwidth: audio.bandwidth || 0,
    audioCodecs: audio.codecs || "",
    selectionReason: `Fallback DASH ${video.width || "?"}x${video.height} (${video.codecs || "unknown codec"}, ${video.bandwidth || 0} bps)`,
  };
}

/**
 * Quality-first, audio-safe video retrieval without re-encoding.
 * Never silently returns a video-only MP4 when `requireAudio` is true.
 * When `strictQuality` is true, refuses to silently downgrade to a lower resolution.
 */
export async function selectAndFetchBestVideo(q, fetchBytes) {
  const requireAudio = q.requireAudio !== false;
  const strictQuality = q.strictQuality === true;
  const allowQualityDowngrade = q.allowQualityDowngrade === true;
  const errors = [];
  const maxProgHeight = Math.max(0, ...(Array.isArray(q.progressiveCandidates) ? q.progressiveCandidates.map((c) => c.height || 0) : [0]));
  const targetHeight = Math.max(q.dash?.height || 0, maxProgHeight);

  // 1. Prefer DASH video+audio pair when it meets or beats progressive resolution
  if (q.dash && q.bestVideo !== false) {
    if (requireAudio && !q.dash.audio) {
      errors.push(`DASH ${q.dash.height || "?"}p has no audio stream`);
    } else {
      try {
        const [video, audio] = await Promise.all([
          fetchBytes(q.dash.video),
          q.dash.audio ? fetchBytes(q.dash.audio) : null,
        ]);
        const out = audio ? muxDash(video, audio) : video;
        const info = inspectMp4Tracks(out);
        if (!info.valid || !info.hasVideo || (requireAudio && !info.hasAudio)) {
          throw new Error(`Muxed DASH failed track check (valid=${info.valid}, video=${info.hasVideo}, audio=${info.hasAudio})`);
        }
        q.onVerified?.({ ...info, source: "dash", selectionReason: q.dash.selectionReason || "DASH best rendition" });
        return out;
      } catch (err) {
        errors.push(`DASH: ${err?.message || err}`);
      }
    }
  }

  // 2. Try progressive candidates in descending resolution/quality order, verifying video + audio tracks
  const candidates = Array.isArray(q.progressiveCandidates) && q.progressiveCandidates.length
    ? q.progressiveCandidates
    : (q.url ? [{ url: q.url, height: 0 }] : []);

  for (const cand of candidates) {
    if (strictQuality && !allowQualityDowngrade && targetHeight > 0 && (cand.height || 0) > 0 && cand.height < targetHeight) {
      errors.push(`Refused silent downgrade from ${targetHeight}p to ${cand.height}p progressive`);
      continue;
    }
    try {
      const bytes = await fetchBytes(cand.url);
      const info = inspectMp4Tracks(bytes);
      if (!info.valid || !info.hasVideo) {
        errors.push(`Progressive invalid/corrupt (${cand.url.slice(0, 48)}...)`);
        continue;
      }
      if (requireAudio && !info.hasAudio) {
        errors.push("Progressive stream is video-only (missing audio track)");
        continue;
      }
      q.onVerified?.({ ...info, source: "progressive", selectionReason: `Progressive ${info.width || cand.width || "?"}x${info.height || cand.height || "?"}` });
      return bytes;
    } catch (err) {
      errors.push(`Progressive fetch: ${err?.message || err}`);
    }
  }

  // 3. Fallback to DASH pair if all progressive candidates were video-only or failed
  if (q.dashFallback && q.dashFallback.audio && q.bestVideo !== false) {
    if (strictQuality && !allowQualityDowngrade && targetHeight > 0 && (q.dashFallback.height || 0) < targetHeight) {
      errors.push(`Refused silent downgrade from ${targetHeight}p to ${q.dashFallback.height}p DASH fallback`);
    } else {
      try {
        const [video, audio] = await Promise.all([
          fetchBytes(q.dashFallback.video),
          fetchBytes(q.dashFallback.audio),
        ]);
        const out = muxDash(video, audio);
        const info = inspectMp4Tracks(out);
        if (info.valid && info.hasVideo && (!requireAudio || info.hasAudio)) {
          q.onVerified?.({ ...info, source: "dash_fallback", selectionReason: q.dashFallback.selectionReason || "DASH fallback" });
          return out;
        }
        errors.push("DASH fallback failed track verification");
      } catch (err) {
        errors.push(`DASH fallback: ${err?.message || err}`);
      }
    }
  }

  throw new Error(`Incomplete or unverified video (${errors.join("; ") || "no valid stream"})`);
}
