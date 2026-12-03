import { useRef, useState } from "react";
import { useAnimationFrame } from "../../lib/analysis";
import { useTranslation } from "react-i18next";
import { logX } from "../../lib/eq";
import { useCanvas } from "./useCanvas";

const FLOOR = -96;
const CEIL = 0;

/**
 * 60 fps FFT analyzer (8192-pt, 96 log bands from the Rust analysis thread).
 * Ballistics: instant attack, ~20 dB/s-ish exponential release, 1.5 s peak hold caps.
 */
export function Spectrum() {
  const { t } = useTranslation();
  const { ref, size, ctx } = useCanvas();
  const smooth = useRef<Float32Array>(new Float32Array(0));
  const peaks = useRef<{ v: Float32Array; t: Float32Array }>({ v: new Float32Array(0), t: new Float32Array(0) });
  const [style, setStyle] = useState<"bars" | "curve">("bars");

  useAnimationFrame((f, dt) => {
    const c = ctx();
    if (!c) return;
    const { w, h } = size.current;
    const n = f.spectrum.length || 96;
    if (smooth.current.length !== n) {
      smooth.current = new Float32Array(n).fill(FLOOR);
      peaks.current = { v: new Float32Array(n).fill(FLOOR), t: new Float32Array(n) };
    }
    const s = smooth.current;
    const pk = peaks.current;
    const release = Math.exp(-dt * 6);
    for (let i = 0; i < n; i++) {
      const v = Math.max(FLOOR, f.spectrum[i] ?? FLOOR);
      s[i] = v > s[i] ? v : v + (s[i] - v) * release;
      if (s[i] >= pk.v[i]) {
        pk.v[i] = s[i];
        pk.t[i] = 1.5;
      } else if ((pk.t[i] -= dt) <= 0) {
        pk.v[i] = Math.max(FLOOR, pk.v[i] - 40 * dt);
      }
    }

    c.clearRect(0, 0, w, h);
    const yOf = (db: number) => h - ((db - FLOOR) / (CEIL - FLOOR)) * h;

    // grid
    c.strokeStyle = "rgba(255,255,255,0.07)";
    c.fillStyle = "rgba(255,255,255,0.35)";
    c.font = "10px ui-monospace, Consolas, monospace";
    c.lineWidth = 1;
    for (const fq of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = Math.round(logX(fq, w)) + 0.5;
      c.beginPath();
      c.moveTo(x, 0);
      c.lineTo(x, h);
      c.stroke();
      c.fillText(fq >= 1000 ? `${fq / 1000}k` : `${fq}`, x + 3, h - 4);
    }
    for (let db = -12; db > FLOOR; db -= 12) {
      const y = Math.round(yOf(db)) + 0.5;
      c.beginPath();
      c.moveTo(0, y);
      c.lineTo(w, y);
      c.stroke();
      c.fillText(`${db}`, 3, y - 3);
    }

    const grad = c.createLinearGradient(0, h, 0, 0);
    grad.addColorStop(0, "rgba(123,47,247,0.85)");
    grad.addColorStop(0.55, "rgba(250,45,110,0.9)");
    grad.addColorStop(1, "rgba(255,196,120,1)");

    const bw = w / n;
    if (style === "bars") {
      c.fillStyle = grad;
      for (let i = 0; i < n; i++) {
        const y = yOf(s[i]);
        c.beginPath();
        c.roundRect(i * bw + 1, y, Math.max(1, bw - 2), h - y, [2, 2, 0, 0]);
        c.fill();
      }
    } else {
      c.beginPath();
      c.moveTo(0, h);
      for (let i = 0; i < n; i++) c.lineTo(i * bw + bw / 2, yOf(s[i]));
      c.lineTo(w, h);
      c.closePath();
      c.globalAlpha = 0.35;
      c.fillStyle = grad;
      c.fill();
      c.globalAlpha = 1;
      c.strokeStyle = grad;
      c.lineWidth = 2;
      c.stroke();
    }
    c.fillStyle = "rgba(255,255,255,0.85)";
    for (let i = 0; i < n; i++) {
      if (pk.v[i] <= FLOOR + 1) continue;
      c.fillRect(i * bw + 1, yOf(pk.v[i]) - 1, Math.max(1, bw - 2), 2);
    }
  });

  return (
    <div className="relative h-full min-h-[140px] w-full">
      <canvas ref={ref} className="absolute inset-0 h-full w-full" />
      <button
        onClick={() => setStyle(style === "bars" ? "curve" : "bars")}
        className="absolute right-1 top-0 rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] text-white/60 hover:bg-white/20"
      >
        {t(`spectrum.${style}`)}
      </button>
    </div>
  );
}
