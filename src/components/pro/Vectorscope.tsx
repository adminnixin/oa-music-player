import { useRef } from "react";
import type { AnalysisFrame } from "../../lib/types";
import { useAnimationFrame } from "../../lib/analysis";
import { useCanvas } from "./useCanvas";

/**
 * Goniometer / vectorscope drawn like an analog CRT with green (P31-style) phosphor.
 * Points are M/S-rotated in Rust (mono = vertical line, out-of-phase = horizontal).
 *
 * Three offscreen layers, composited additively over a cached screen/graticule:
 *  - trace: the beam, drawn as a continuous line whose brightness falls with beam speed
 *    (a fast-moving beam deposits less energy). Decays in ~50 ms.
 *  - afterglow: fed from the trace *as it fades*, so it builds up a beat later and lingers
 *    for about a second: the delayed glow of a real phosphor.
 *  - bloom: a downscaled copy of both, stretched back up as a soft halo.
 * All decay is time-based, so it looks the same at 60 and 144 Hz.
 */

const TRACE_TAU = 0.05; // s, beam trail
const GLOW_TAU = 0.9; // s, afterglow tail
const GLOW_FEED_TAU = 0.1; // s, how quickly the fading trace charges the afterglow
const GLOW_STEP = 0.15; // s; the slow tail decays in steps so 8-bit rounding can't stall it
const BEAM = "rgb(70,255,125)"; // P31 green; overlapping passes saturate toward white-hot
const GRID = "rgba(110,255,160,";

type Layers = {
  w: number;
  h: number;
  trace: OffscreenCanvasRenderingContext2D;
  glow: OffscreenCanvasRenderingContext2D;
  bloom: OffscreenCanvasRenderingContext2D;
  screen: OffscreenCanvasRenderingContext2D;
  glowAcc: number;
  /** Seconds since the beam last drew; long idle wipes the 8-bit residue for good. */
  idle: number;
};

const layer = (w: number, h: number) => new OffscreenCanvas(Math.max(1, w), Math.max(1, h)).getContext("2d")!;

/** Fade a layer toward transparent by `amount` (0..1). */
function decay(c: OffscreenCanvasRenderingContext2D, amount: number) {
  c.globalCompositeOperation = "destination-out";
  c.fillStyle = `rgba(0,0,0,${amount})`;
  c.fillRect(0, 0, c.canvas.width, c.canvas.height);
  c.globalCompositeOperation = "source-over";
}

/** Dark CRT face, graticule and tick marks; redrawn only when the size changes. */
function drawScreen(c: OffscreenCanvasRenderingContext2D, w: number, h: number, dpr: number) {
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  const r = Math.min(w, h) / 2 - 6;
  const cx = w / 2;
  const cy = h / 2;

  const face = c.createRadialGradient(cx, cy, r * 0.1, cx, cy, r * 1.04);
  face.addColorStop(0, "rgba(6,26,14,0.55)");
  face.addColorStop(0.75, "rgba(3,14,8,0.62)");
  face.addColorStop(1, "rgba(0,0,0,0.75)");
  c.fillStyle = face;
  c.beginPath();
  c.arc(cx, cy, r + 3, 0, Math.PI * 2);
  c.fill();

  c.lineWidth = 1;
  c.strokeStyle = GRID + "0.16)";
  c.beginPath();
  c.arc(cx, cy, r, 0, Math.PI * 2);
  c.stroke();

  c.strokeStyle = GRID + "0.09)";
  c.beginPath();
  c.arc(cx, cy, r * 0.5, 0, Math.PI * 2);
  c.moveTo(cx - r, cy);
  c.lineTo(cx + r, cy);
  c.moveTo(cx, cy - r);
  c.lineTo(cx, cy + r);
  const d = r * Math.SQRT1_2;
  c.moveTo(cx - d, cy - d);
  c.lineTo(cx + d, cy + d);
  c.moveTo(cx + d, cy - d);
  c.lineTo(cx - d, cy + d);
  // minor ticks along both axes, like an engraved graticule
  for (let i = -10; i <= 10; i++) {
    if (i === 0) continue;
    const p = (i / 10) * r;
    const t = i % 5 === 0 ? 4 : 2;
    c.moveTo(cx + p, cy - t);
    c.lineTo(cx + p, cy + t);
    c.moveTo(cx - t, cy + p);
    c.lineTo(cx + t, cy + p);
  }
  c.stroke();

  // faint glass reflection, top-left
  const glare = c.createLinearGradient(cx - r, cy - r, cx, cy);
  glare.addColorStop(0, "rgba(255,255,255,0.06)");
  glare.addColorStop(1, "rgba(255,255,255,0)");
  c.fillStyle = glare;
  c.beginPath();
  c.arc(cx, cy, r, Math.PI * 0.95, Math.PI * 1.55);
  c.arc(cx - r * 0.12, cy - r * 0.12, r * 0.86, Math.PI * 1.55, Math.PI * 0.95, true);
  c.fill();

  c.fillStyle = GRID + "0.45)";
  c.font = "10px ui-monospace, Consolas, monospace";
  c.fillText("L", cx - d - 10, cy - d - 2);
  c.fillText("R", cx + d + 4, cy - d - 2);
  c.fillText("M", cx - 3, Math.max(10, cy - r - 2));
  c.fillText("S", cx + r + 3, cy + 3);
}

/** Beam path. Segments are binned by length; shorter (slower) ones are brighter. */
function drawBeam(c: OffscreenCanvasRenderingContext2D, pts: number[], w: number, h: number, dpr: number) {
  const r = Math.min(w, h) / 2 - 6;
  const cx = w / 2;
  const cy = h / 2;
  const bins = [new Path2D(), new Path2D(), new Path2D(), new Path2D()];
  let px = 0;
  let py = 0;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    // soft knee so quiet material still fills the scope
    const x = cx + Math.tanh(pts[i] * 1.6) * r;
    const y = cy - Math.tanh(pts[i + 1] * 1.6) * r;
    if (i > 0) {
      const len = Math.hypot(x - px, y - py) / r; // fraction of the radius
      const bin = len < 0.02 ? 0 : len < 0.06 ? 1 : len < 0.15 ? 2 : 3;
      bins[bin].moveTo(px, py);
      bins[bin].lineTo(x, y);
    }
    px = x;
    py = y;
  }
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.globalCompositeOperation = "lighter";
  c.lineCap = "round";
  c.strokeStyle = BEAM;
  c.lineWidth = 1.3;
  const alpha = [0.55, 0.32, 0.16, 0.06];
  bins.forEach((p, i) => {
    c.globalAlpha = alpha[i];
    c.stroke(p);
  });
  c.globalAlpha = 1;
  c.globalCompositeOperation = "source-over";
  c.setTransform(1, 0, 0, 1, 0, 0);
}

/** One display frame. Returns the (possibly re-created) layers to keep for the next one. */
export function renderScope(
  c: CanvasRenderingContext2D,
  prev: Layers | null,
  pts: number[],
  fresh: boolean,
  dt: number,
  w: number,
  h: number,
  dpr: number,
): Layers {
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);

  let L = prev;
  if (!L || L.w !== pw || L.h !== ph) {
    L = {
      w: pw,
      h: ph,
      trace: layer(pw, ph),
      glow: layer(pw, ph),
      bloom: layer(Math.ceil(pw / 4), Math.ceil(ph / 4)),
      screen: layer(pw, ph),
      glowAcc: 0,
      idle: 0,
    };
    drawScreen(L.screen, w, h, dpr);
  }

  // 1. The fading trace charges the afterglow, then fades itself.
  L.glow.globalCompositeOperation = "lighter";
  L.glow.globalAlpha = 0.5 * (1 - Math.exp(-dt / GLOW_FEED_TAU));
  L.glow.drawImage(L.trace.canvas, 0, 0);
  L.glow.globalAlpha = 1;
  L.glow.globalCompositeOperation = "source-over";
  decay(L.trace, 1 - Math.exp(-dt / TRACE_TAU));
  L.glowAcc += dt;
  if (L.glowAcc >= GLOW_STEP) {
    decay(L.glow, 1 - Math.exp(-L.glowAcc / GLOW_TAU));
    L.glowAcc = 0;
  }

  // 2. New beam, only for a fresh analysis frame (the display may outrun 60 Hz frames)
  //    and only when there is signal: a parked dot would just burn in.
  if (fresh) {
    let peak = 0;
    for (let i = 0; i < pts.length; i++) peak = Math.max(peak, Math.abs(pts[i]));
    if (peak > 1e-4) {
      drawBeam(L.trace, pts, w, h, dpr);
      L.idle = 0;
    }
  }
  L.idle += dt;
  if (L.idle > GLOW_TAU * 5 && L.idle - dt <= GLOW_TAU * 5) {
    L.trace.clearRect(0, 0, L.w, L.h);
    L.glow.clearRect(0, 0, L.w, L.h);
  }

  // 3. Bloom: downscale both layers, then stretch back up (bilinear) as a halo.
  const b = L.bloom;
  b.clearRect(0, 0, b.canvas.width, b.canvas.height);
  b.globalCompositeOperation = "lighter";
  b.drawImage(L.glow.canvas, 0, 0, b.canvas.width, b.canvas.height);
  b.drawImage(L.trace.canvas, 0, 0, b.canvas.width, b.canvas.height);
  b.globalCompositeOperation = "source-over";

  // 4. Composite in device pixels.
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, pw, ph);
  c.drawImage(L.screen.canvas, 0, 0);
  c.globalCompositeOperation = "lighter";
  c.imageSmoothingQuality = "high";
  c.globalAlpha = 0.7;
  c.drawImage(b.canvas, 0, 0, pw, ph);
  c.globalAlpha = 0.85;
  c.drawImage(L.glow.canvas, 0, 0);
  c.globalAlpha = 1;
  c.drawImage(L.trace.canvas, 0, 0);
  c.globalCompositeOperation = "source-over";
  return L;
}

export function Vectorscope() {
  const { ref, size, ctx } = useCanvas();
  const layers = useRef<Layers | null>(null);
  const lastFrame = useRef<AnalysisFrame | null>(null);

  useAnimationFrame((f, dt) => {
    const c = ctx();
    if (!c) return;
    const { w, h, dpr } = size.current;
    if (Math.min(w, h) / 2 - 6 <= 4) return; // not laid out yet
    const fresh = f !== lastFrame.current;
    lastFrame.current = f;
    layers.current = renderScope(c, layers.current, f.scope, fresh, dt, w, h, dpr);
  });

  return (
    <div className="relative h-full min-h-[160px] w-full">
      <canvas ref={ref} className="absolute inset-0 h-full w-full" />
    </div>
  );
}
