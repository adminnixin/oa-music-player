import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useAnimationFrame } from "../../lib/analysis";
import { useCanvas } from "./useCanvas";

const MIN_DB = -60;

/**
 * Peak / RMS meters (dBFS, IEC-ish scale with peak hold), EBU R128 loudness readouts
 * (momentary, short-term, integrated LUFS) and a phase correlation bar.
 */
export function Meters() {
  const { t } = useTranslation();
  const { ref, size, ctx } = useCanvas();
  const st = useRef({ peak: [MIN_DB, MIN_DB], hold: [MIN_DB, MIN_DB], holdT: [0, 0], rms: [MIN_DB, MIN_DB], corr: 0, over: [0, 0] });
  const txt = useRef<HTMLDivElement>(null);

  useAnimationFrame((f, dt) => {
    const c = ctx();
    if (!c) return;
    const s = st.current;
    const fall = 26 * dt; // dB per frame-second (peak programme meter fallback)
    for (let ch = 0; ch < 2; ch++) {
      const p = Math.max(MIN_DB, f.peak[ch]);
      s.peak[ch] = p > s.peak[ch] ? p : Math.max(p, s.peak[ch] - fall);
      s.rms[ch] += (Math.max(MIN_DB, f.rms[ch]) - s.rms[ch]) * Math.min(1, dt * 12);
      if (p >= s.hold[ch]) {
        s.hold[ch] = p;
        s.holdT[ch] = 2;
      } else if ((s.holdT[ch] -= dt) <= 0) s.hold[ch] = Math.max(MIN_DB, s.hold[ch] - fall);
      if (f.peak[ch] >= -0.1) s.over[ch] = 1.5;
      else s.over[ch] = Math.max(0, s.over[ch] - dt);
    }
    s.corr += (f.correlation - s.corr) * Math.min(1, dt * 8);

    const { w, h } = size.current;
    c.clearRect(0, 0, w, h);
    const barH = Math.max(8, (h - 46) / 2 - 6);
    const xOf = (db: number) => ((db - MIN_DB) / -MIN_DB) * (w - 28);
    for (let ch = 0; ch < 2; ch++) {
      const y = ch * (barH + 6);
      c.fillStyle = "rgba(255,255,255,0.08)";
      c.fillRect(0, y, w - 28, barH);
      const g = c.createLinearGradient(0, 0, w - 28, 0);
      g.addColorStop(0, "#34c759");
      g.addColorStop(xOf(-12) / (w - 28), "#34c759");
      g.addColorStop(xOf(-6) / (w - 28), "#ffcc00");
      g.addColorStop(xOf(-1) / (w - 28), "#ff3b30");
      c.fillStyle = g;
      c.fillRect(0, y, xOf(s.peak[ch]), barH);
      c.fillStyle = "rgba(255,255,255,0.55)";
      c.fillRect(0, y + barH * 0.35, xOf(s.rms[ch]), barH * 0.3);
      c.fillStyle = "#fff";
      c.fillRect(xOf(s.hold[ch]) - 1, y, 2, barH);
      c.fillStyle = s.over[ch] > 0 ? "#ff3b30" : "rgba(255,255,255,0.15)";
      c.beginPath();
      c.roundRect(w - 22, y, 22, barH, 3);
      c.fill();
      c.fillStyle = "rgba(255,255,255,0.7)";
      c.font = "600 10px system-ui";
      c.fillText(ch ? "R" : "L", w - 15, y + barH / 2 + 3.5);
    }
    // scale
    const sy = 2 * (barH + 6) + 2;
    c.fillStyle = "rgba(255,255,255,0.4)";
    c.font = "10px ui-monospace, Consolas, monospace";
    for (const db of [-60, -48, -36, -24, -18, -12, -6, -3, 0]) {
      const x = xOf(db);
      c.fillRect(x, sy, 1, 4);
      if (db !== -3) c.fillText(`${db}`, Math.min(x - 6, w - 44), sy + 14);
    }
    // correlation
    const cy = sy + 22;
    const cw = w - 28;
    c.fillStyle = "rgba(255,255,255,0.08)";
    c.fillRect(0, cy, cw, 6);
    c.fillStyle = s.corr < 0 ? "#ff3b30" : "#5ac8fa";
    const mid = cw / 2;
    const cx = mid + (s.corr * cw) / 2;
    c.fillRect(Math.min(mid, cx), cy, Math.abs(cx - mid), 6);
    c.fillStyle = "rgba(255,255,255,0.5)";
    c.fillRect(mid, cy - 2, 1, 10);
    c.fillText("-1", 0, cy + 17);
    c.fillText(t("meters.corr"), mid - 10, cy + 17);
    c.fillText("+1", cw - 12, cy + 17);

    if (txt.current) {
      const fmt = (v: number) => (v <= -98 ? "—" : v.toFixed(1));
      txt.current.innerHTML =
        `<div><b>${fmt(f.lufsM)}</b><span>M</span></div>` +
        `<div><b>${fmt(f.lufsS)}</b><span>S</span></div>` +
        `<div><b>${fmt(f.lufsI)}</b><span>I LUFS</span></div>` +
        `<div><b>${fmt(Math.max(s.hold[0], s.hold[1]))}</b><span>${t("meters.peak")}</span></div>`;
    }
  });

  return (
    <div className="flex h-full min-h-[150px] flex-col gap-2">
      <div
        ref={txt}
        className="tabular grid grid-cols-4 gap-2 text-center [&_b]:block [&_b]:text-[20px] [&_b]:font-semibold [&_span]:text-[10px] [&_span]:uppercase [&_span]:tracking-wider [&_span]:text-white/45"
      />
      <div className="relative min-h-[90px] flex-1">
        <canvas ref={ref} className="absolute inset-0 h-full w-full" />
      </div>
    </div>
  );
}
