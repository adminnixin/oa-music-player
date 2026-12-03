import type { DspSettings, EqBand } from "./types";

/**
 * RBJ biquad magnitude response, mirroring src-tauri/src/audio/dsp.rs so the EQ curve
 * can be redrawn at 60 fps while dragging nodes, without round-tripping to Rust.
 */
function coeffs(b: EqBand, fs: number) {
  const f = Math.min(Math.max(b.freq, 10), fs * 0.49);
  const w0 = (2 * Math.PI * f) / fs;
  const sn = Math.sin(w0);
  const cs = Math.cos(w0);
  const q = Math.max(b.q, 0.05);
  const alpha = sn / (2 * q);
  const A = Math.pow(10, b.gain / 40);
  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  switch (b.kind) {
    case "peak":
      [b0, b1, b2, a0, a1, a2] = [1 + alpha * A, -2 * cs, 1 - alpha * A, 1 + alpha / A, -2 * cs, 1 - alpha / A];
      break;
    case "lowPass":
      [b0, b1, b2, a0, a1, a2] = [(1 - cs) / 2, 1 - cs, (1 - cs) / 2, 1 + alpha, -2 * cs, 1 - alpha];
      break;
    case "highPass":
      [b0, b1, b2, a0, a1, a2] = [(1 + cs) / 2, -(1 + cs), (1 + cs) / 2, 1 + alpha, -2 * cs, 1 - alpha];
      break;
    case "notch":
      [b0, b1, b2, a0, a1, a2] = [1, -2 * cs, 1, 1 + alpha, -2 * cs, 1 - alpha];
      break;
    case "bandPass":
      [b0, b1, b2, a0, a1, a2] = [alpha, 0, -alpha, 1 + alpha, -2 * cs, 1 - alpha];
      break;
    case "lowShelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      [b0, b1, b2, a0, a1, a2] = [
        A * (A + 1 - (A - 1) * cs + s), 2 * A * (A - 1 - (A + 1) * cs), A * (A + 1 - (A - 1) * cs - s),
        A + 1 + (A - 1) * cs + s, -2 * (A - 1 + (A + 1) * cs), A + 1 + (A - 1) * cs - s,
      ];
      break;
    }
    case "highShelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      [b0, b1, b2, a0, a1, a2] = [
        A * (A + 1 + (A - 1) * cs + s), -2 * A * (A - 1 + (A + 1) * cs), A * (A + 1 + (A - 1) * cs - s),
        A + 1 - (A - 1) * cs + s, 2 * (A - 1 - (A + 1) * cs), A + 1 - (A - 1) * cs - s,
      ];
      break;
    }
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

export function bandResponseDb(b: EqBand, f: number, fs = 48000) {
  const [b0, b1, b2, a1, a2] = coeffs(b, fs);
  const w = (2 * Math.PI * f) / fs;
  const c1 = Math.cos(w), s1 = -Math.sin(w), c2 = Math.cos(2 * w), s2 = -Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2, ni = b1 * s1 + b2 * s2;
  const dr = 1 + a1 * c1 + a2 * c2, di = a1 * s1 + a2 * s2;
  return 10 * Math.log10(Math.max(1e-30, (nr * nr + ni * ni) / Math.max(1e-30, dr * dr + di * di)));
}

export function totalResponseDb(s: DspSettings, f: number, fs = 48000) {
  let db = s.preampDb;
  for (const b of s.bands) if (b.enabled) db += bandResponseDb(b, f, fs);
  return db;
}

export const EQ_PRESETS: Record<string, number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "Bass Boost": [5, 4, 3, 1.5, 0, 0, 0, 0, 0, 0],
  "Vocal Presence": [-1, -1, 0, 1, 2, 3, 2.5, 1, 0, 0],
  "Treble Air": [0, 0, 0, 0, 0, 0, 1, 2, 3, 4],
  Loudness: [4, 3, 1, 0, -1, -1, 0, 1, 3, 4],
  Harman: [4.5, 4, 2.5, 0.5, -0.5, 0, 1, 2, 0.5, -1.5],
};

export const logX = (f: number, w: number, fmin = 20, fmax = 20000) =>
  (Math.log10(f / fmin) / Math.log10(fmax / fmin)) * w;
export const xToFreq = (x: number, w: number, fmin = 20, fmax = 20000) =>
  fmin * Math.pow(fmax / fmin, Math.min(1, Math.max(0, x / w)));
