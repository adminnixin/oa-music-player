import type { Track } from "./types";

export function fmtTime(s: number) {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  const h = Math.floor(m / 60);
  return h > 0
    ? `${h}:${String(m % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${m}:${String(sec).padStart(2, "0")}`;
}

export function fmtRate(hz: number) {
  if (!hz) return "";
  if (hz >= 1_000_000) return `${(hz / 1_000_000).toFixed(4).replace(/0+$/, "")} MHz`;
  return `${(hz / 1000).toFixed(1).replace(/\.0$/, "")} kHz`;
}

/** e.g. "FLAC · 24-bit / 96 kHz" or "DSD64 · 2.8224 MHz" */
export function qualityLabel(t: Track) {
  if (t.format.startsWith("DSD")) return `${t.format} · ${fmtRate(t.sampleRate)}`;
  const lossy = ["MP3", "AAC", "OGG", "OGA"].includes(t.format);
  if (lossy) return `${t.format}${t.bitrate ? ` · ${t.bitrate} kbps` : ""}`;
  return `${t.format}${t.bitDepth ? ` · ${t.bitDepth}-bit` : ""} / ${fmtRate(t.sampleRate)}`;
}

export function isHiRes(t: Track) {
  return t.format.startsWith("DSD") || (t.bitDepth ?? 0) > 16 || t.sampleRate > 48000;
}
