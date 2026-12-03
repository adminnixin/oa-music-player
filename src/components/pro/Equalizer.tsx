import { motion } from "motion/react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EQ_PRESETS, bandResponseDb, logX, totalResponseDb, xToFreq } from "../../lib/eq";
import { springs } from "../../lib/springs";
import type { EqBand, FilterKind } from "../../lib/types";
import { usePlayer } from "../../store/player";
import { useDsp } from "./useDsp";
import { useElementSize } from "../../lib/useElementSize";

const RANGE = 15; // ±dB shown
const KINDS: FilterKind[] = ["peak", "lowShelf", "highShelf", "lowPass", "highPass", "notch", "bandPass"];
const COLORS = ["#ff6b81", "#ff9f43", "#feca57", "#1dd1a1", "#48dbfb", "#54a0ff", "#5f27cd", "#c56cf0", "#ff9ff3", "#f368e0"];

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className="flex items-center gap-2 rounded-md text-[12px] text-white/75 outline-none focus-visible:ring-2 focus-visible:ring-white/50"
      title={label}
    >
      <span className={`relative h-[18px] w-[30px] rounded-full transition-colors ${on ? "bg-[var(--color-ok)]" : "bg-white/20"}`}>
        <motion.span
          layout
          transition={springs.press}
          className="absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white shadow"
          style={{ left: on ? 14 : 2 }}
        />
      </span>
      {label}
    </button>
  );
}

/**
 * Parametric EQ. Drag a node: x = frequency (log), y = gain. Wheel over a node: Q.
 * Double-click a node: reset gain. The curve is computed in JS from the same RBJ
 * formulas the Rust DSP uses, so what you see is what you hear.
 */
export function Equalizer() {
  const { t } = useTranslation();
  const [dsp, update] = useDsp();
  const fs = usePlayer((s) => s.snap?.output?.sampleRate ?? 48000);
  const svg = useRef<SVGSVGElement>(null);
  const [sel, setSel] = useState(0);
  const [sizeRef, dims] = useElementSize({ w: 600, h: 200 });
  const drag = useRef<number | null>(null);

  if (!dsp) return <div className="text-white/40">{t("eq.engineNotReady")}</div>;
  const { w, h } = dims;
  const yOf = (db: number) => h / 2 - (db / RANGE) * (h / 2 - 8);
  const dbOf = (y: number) => ((h / 2 - y) / (h / 2 - 8)) * RANGE;

  const setBand = (i: number, patch: Partial<EqBand>) => {
    const bands = dsp.bands.map((b, j) => (j === i ? { ...b, ...patch } : b));
    update({ bands, eqEnabled: true });
  };

  const path = (fn: (f: number) => number) => {
    let d = "";
    for (let x = 0; x <= w; x += 3) {
      const db = Math.max(-RANGE - 3, Math.min(RANGE + 3, fn(xToFreq(x, w))));
      d += `${x === 0 ? "M" : "L"}${x},${yOf(db).toFixed(1)}`;
    }
    return d;
  };
  const total = path((f) => totalResponseDb(dsp, f, fs));
  const maxBoost = Math.max(0, ...Array.from({ length: 60 }, (_, i) => totalResponseDb(dsp, 20 * Math.pow(1000, i / 59), fs)));

  return (
    <div className="flex h-full min-h-[260px] flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <Toggle on={dsp.eqEnabled} onChange={(v) => update({ eqEnabled: v })} label="EQ" />
        <select
          className="rounded-md bg-white/10 px-2 py-1 text-[12px] outline-none"
          value=""
          onChange={(e) => {
            const g = EQ_PRESETS[e.target.value];
            if (g) update({ eqEnabled: true, bands: dsp.bands.map((b, i) => ({ ...b, gain: g[i] ?? 0 })) });
          }}
        >
          <option value="">{t("eq.presets")}</option>
          {Object.keys(EQ_PRESETS).map((p) => (
            <option key={p} value={p}>
              {t(`eq.preset.${p}`)}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-2 text-[12px] text-white/70">
          {t("eq.preamp")}
          <input
            type="range"
            className="slider w-28"
            min={-18}
            max={6}
            step={0.1}
            value={dsp.preampDb}
            style={{ ["--fill" as string]: `${((dsp.preampDb + 18) / 24) * 100}%` }}
            onChange={(e) => update({ preampDb: Number(e.target.value) })}
          />
          <span className="tabular w-12 text-white/50">{dsp.preampDb.toFixed(1)} dB</span>
        </label>
        {maxBoost > 0.5 && dsp.eqEnabled && (
          <button
            onClick={() => update({ preampDb: -Math.ceil(maxBoost * 10) / 10 + dsp.preampDb })}
            className="rounded-md bg-amber-400/20 px-2 py-0.5 text-[11px] text-amber-200"
            title={t("eq.clipGuardTip")}
          >
            {t("eq.clipGuard", { db: maxBoost.toFixed(1) })}
          </button>
        )}
      </div>

      <div
        className="relative min-h-[150px] flex-1"
        ref={sizeRef}
      >
        <svg
          ref={svg}
          width={w}
          height={h}
          className={`absolute inset-0 touch-none ${dsp.eqEnabled ? "" : "opacity-45"}`}
          onPointerMove={(e) => {
            if (drag.current === null) return;
            const r = svg.current!.getBoundingClientRect();
            const x = e.clientX - r.left;
            const y = e.clientY - r.top;
            setBand(drag.current, {
              freq: Math.round(xToFreq(x, w)),
              gain: Math.round(Math.max(-RANGE, Math.min(RANGE, dbOf(y))) * 10) / 10,
            });
          }}
          onPointerUp={() => (drag.current = null)}
        >
          {[20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000].map((f) => (
            <g key={f}>
              <line x1={logX(f, w)} x2={logX(f, w)} y1={0} y2={h} stroke="rgba(255,255,255,0.06)" />
              <text x={logX(f, w) + 3} y={h - 4} fontSize={9} fill="rgba(255,255,255,0.35)">
                {f >= 1000 ? `${f / 1000}k` : f}
              </text>
            </g>
          ))}
          {[-12, -6, 0, 6, 12].map((db) => (
            <g key={db}>
              <line x1={0} x2={w} y1={yOf(db)} y2={yOf(db)} stroke={db === 0 ? "rgba(255,255,255,0.2)" : "rgba(255,255,255,0.06)"} />
              <text x={3} y={yOf(db) - 3} fontSize={9} fill="rgba(255,255,255,0.35)">
                {db > 0 ? `+${db}` : db}
              </text>
            </g>
          ))}
          {dsp.bands.map(
            (b, i) =>
              b.enabled &&
              i === sel && (
                <path
                  key={`b${i}`}
                  d={path((f) => bandResponseDb(b, f, fs))}
                  fill="none"
                  stroke={COLORS[i % COLORS.length]}
                  strokeOpacity={0.6}
                  strokeDasharray="3 3"
                />
              ),
          )}
          <path d={`${total}L${w},${yOf(0)}L0,${yOf(0)}Z`} fill="url(#eqfill)" opacity={0.35} />
          <path d={total} fill="none" stroke="#fff" strokeWidth={2} />
          <defs>
            <linearGradient id="eqfill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fa2d6e" />
              <stop offset="1" stopColor="#7b2ff7" stopOpacity={0.2} />
            </linearGradient>
          </defs>
          {dsp.bands.map((b, i) => (
            <motion.circle
              key={i}
              cx={logX(b.freq, w)}
              cy={yOf(["lowPass", "highPass", "notch", "bandPass"].includes(b.kind) ? 0 : b.gain)}
              r={i === sel ? 8 : 6}
              fill={b.enabled ? COLORS[i % COLORS.length] : "rgba(255,255,255,0.3)"}
              stroke="#fff"
              strokeWidth={i === sel ? 2 : 1}
              whileHover={{ scale: 1.3 }}
              transition={springs.press}
              style={{ cursor: "grab" }}
              onPointerDown={(e) => {
                (e.target as Element).setPointerCapture(e.pointerId);
                drag.current = i;
                setSel(i);
              }}
              onDoubleClick={() => setBand(i, { gain: 0 })}
              onWheel={(e) => setBand(i, { q: Math.max(0.1, Math.min(18, b.q * (e.deltaY < 0 ? 1.1 : 0.9))) })}
            />
          ))}
        </svg>
      </div>

      {dsp.bands[sel] && (
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className="font-semibold" style={{ color: COLORS[sel % COLORS.length] }}>
            {t("eq.band", { n: sel + 1 })}
          </span>
          <select
            className="min-w-20 flex-1 rounded-md bg-white/10 px-1.5 py-1 outline-none"
            value={dsp.bands[sel].kind}
            onChange={(e) => setBand(sel, { kind: e.target.value as FilterKind })}
          >
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`eq.kind.${k}`)}
              </option>
            ))}
          </select>
          <NumberField label="Hz" value={dsp.bands[sel].freq} min={10} max={22000} step={1} onChange={(v) => setBand(sel, { freq: v })} />
          <NumberField label="dB" value={dsp.bands[sel].gain} min={-24} max={24} step={0.1} onChange={(v) => setBand(sel, { gain: v })} />
          <NumberField label="Q" value={dsp.bands[sel].q} min={0.1} max={18} step={0.01} onChange={(v) => setBand(sel, { q: v })} />
        </div>
      )}
    </div>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="flex min-w-[76px] flex-1 basis-[76px] items-center gap-1 rounded-md bg-white/10 px-1.5 py-1">
      <input
        type="number"
        className="tabular w-full min-w-0 bg-transparent outline-none"
        value={Number(value.toFixed(2))}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(Math.max(min, Math.min(max, v)));
        }}
      />
      <span className="text-white/40">{label}</span>
    </label>
  );
}
