import { errorText } from "../../lib/errors";
import { useEffect, useState } from "react";
import { ArrowRight, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api, isTauri } from "../../lib/api";
import { fmtRate } from "../../lib/format";
import type { DeviceInfo } from "../../lib/types";
import { useSlider } from "../../lib/useSlider";
import { useNowPlaying, usePlayer } from "../../store/player";
import { Toggle } from "./Equalizer";

// Shared across mounts: Studio remounts on every mode switch and must not re-enumerate.
let devicesCache: Promise<DeviceInfo[]> | null = null;
const loadDevices = (refresh = false) => {
  if (!devicesCache || refresh) devicesCache = api.outputDevices().catch(() => []);
  return devicesCache;
};

function Node({ label, sub, tone = "plain" }: { label: string; sub?: string; tone?: "plain" | "warn" | "ok" }) {
  const c = tone === "warn" ? "bg-amber-400/15 text-amber-200" : tone === "ok" ? "bg-emerald-400/15 text-emerald-200" : "bg-white/10";
  return (
    <div className={`rounded-lg px-2 py-1 text-center ${c}`}>
      <div className="text-[11px] font-semibold">{label}</div>
      {sub && <div className="text-[10px] opacity-70">{sub}</div>}
    </div>
  );
}

/** Output device, exclusive/bit-perfect mode, sample-rate lock, crossfade, speed. */
export function OutputPanel() {
  const { t } = useTranslation();
  const snap = usePlayer((s) => s.snap);
  const now = useNowPlaying();
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const xf = useSlider(snap?.crossfade ?? 0, (v) => api.setCrossfade(v, snap?.crossfadeSkipSameAlbum ?? true));
  const speed = useSlider(snap?.speed ?? 1, (v) => api.setSpeed(v));

  useEffect(() => {
    let alive = true;
    if (isTauri) loadDevices().then((d) => alive && setDevices(d));
    return () => {
      alive = false;
    };
  }, []);
  if (!snap) return null;
  const cfg = snap.outputConfig;
  const out = snap.output;
  const dspOn = !(
    !snap.dsp.eqEnabled &&
    !snap.dsp.crossfeedEnabled &&
    !(snap.dsp.widthEnabled && snap.dsp.width !== 1) &&
    !snap.dsp.limiterEnabled
  );
  const track = now?.track;

  return (
    <div className="flex h-full flex-col gap-3 text-[12px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <Node label={track?.format ?? "—"} sub={snap.sourceRate ? `${track?.bitDepth ? `${track.bitDepth}-bit · ` : ""}${fmtRate(snap.sourceRate)}` : undefined} />
        <ArrowRight size={12} className="text-white/30" />
        {snap.resampling && (
          <>
            <Node label={t("output.resample")} sub={`${fmtRate(snap.sourceRate ?? 0)} → ${fmtRate(out?.sampleRate ?? 0)}`} tone="warn" />
            <ArrowRight size={12} className="text-white/30" />
          </>
        )}
        {snap.speed !== 1 && (
          <>
            <Node label="WSOLA" sub={`${snap.speed.toFixed(2)}×`} tone="warn" />
            <ArrowRight size={12} className="text-white/30" />
          </>
        )}
        {dspOn && (
          <>
            <Node label="DSP" sub="64-bit" tone="warn" />
            <ArrowRight size={12} className="text-white/30" />
          </>
        )}
        {snap.volume < 1 && (
          <>
            <Node label={t("output.volume")} sub={`${Math.round(snap.volume * 100)}%`} tone="warn" />
            <ArrowRight size={12} className="text-white/30" />
          </>
        )}
        <Node label={out?.exclusive ? t("output.exclusiveNode") : t("output.shared")} sub={out ? `${out.format.replace(/ (shared|exclusive)$/, "")} · ${fmtRate(out.sampleRate)}` : t("output.noDevice")} tone={snap.bitPerfect ? "ok" : "plain"} />
      </div>
      {snap.bitPerfect ? (
        <div className="text-emerald-300">{t("output.bitPerfectMsg")}</div>
      ) : out?.exclusive ? (
        <div className="text-white/45">{t("output.bitPerfectHint")}</div>
      ) : null}

      <label className="flex items-center gap-2">
        <span className="w-20 text-white/60">{t("output.device")}</span>
        <select
          className="min-w-0 flex-1 rounded-md bg-white/10 px-2 py-1 outline-none"
          value={cfg.device ?? ""}
          onChange={(e) => api.outputSet({ ...cfg, device: e.target.value || null })}
          onFocus={() => isTauri && loadDevices(true).then(setDevices)}
        >
          <option value="">{t("output.systemDefault")}</option>
          {devices.map((d) => (
            <option key={d.name} value={d.name}>
              {d.name}
              {d.isDefault ? ` ${t("output.isDefault")}` : ""}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-4">
        <Toggle on={cfg.exclusive} onChange={(v) => api.outputSet({ ...cfg, exclusive: v })} label={t("output.exclusive")} />
        <Toggle on={cfg.rateLock} onChange={(v) => api.outputSet({ ...cfg, rateLock: v })} label={t("output.rateLock")} />
      </div>

      <label className="flex items-center gap-2">
        <span className="w-20 text-white/60">{t("output.crossfade")}</span>
        <input
          type="range"
          className="slider flex-1"
          min={0}
          max={12}
          step={0.5}
          {...xf.props}
          style={{ ["--fill" as string]: `${(xf.value / 12) * 100}%` }}
        />
        <span className="tabular w-10 text-right text-white/50">{xf.value === 0 ? t("output.off") : `${xf.value}s`}</span>
      </label>
      <Toggle
        on={snap.crossfadeSkipSameAlbum}
        onChange={(v) => api.setCrossfade(snap.crossfade, v)}
        label={t("output.keepGapless")}
      />

      <label className="flex items-center gap-2">
        <span className="w-20 text-white/60">{t("output.speed")}</span>
        <input
          type="range"
          className="slider flex-1"
          min={0.5}
          max={2}
          step={0.01}
          {...speed.props}
          style={{ ["--fill" as string]: `${((speed.value - 0.5) / 1.5) * 100}%` }}
        />
        <span className="tabular w-10 text-right text-white/50">{speed.value.toFixed(2)}×</span>
        <button onClick={() => api.setSpeed(1)} className="text-white/40 hover:text-white" title={t("output.resetSpeed")}>
          <RotateCcw size={13} />
        </button>
      </label>
      {snap.error && <div className="rounded-md bg-red-500/15 px-2 py-1 text-red-200">{errorText(snap.error)}</div>}
    </div>
  );
}
