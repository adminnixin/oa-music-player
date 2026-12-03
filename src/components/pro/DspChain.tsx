import { Reorder } from "motion/react";
import { GripVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { springs } from "../../lib/springs";
import type { DspSettings, StageKind } from "../../lib/types";
import { Toggle } from "./Equalizer";
import { useDsp } from "./useDsp";

// Names/descriptions come from `dsp.stage.<kind>` in the locale files.
const ENABLE_KEY: Record<StageKind, keyof DspSettings> = {
  eq: "eqEnabled",
  crossfeed: "crossfeedEnabled",
  width: "widthEnabled",
  limiter: "limiterEnabled",
};

function Param({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (v: number) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-[11px] text-white/60">
      <span className="w-14">{label}</span>
      <input
        type="range"
        className="slider flex-1"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ ["--fill" as string]: `${((value - min) / (max - min)) * 100}%` }}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="tabular w-14 text-right">
        {value.toFixed(step < 1 ? 1 : 0)} {unit}
      </span>
    </label>
  );
}

/** Drag stages to change the processing order; the engine applies them top to bottom. */
export function DspChain() {
  const { t } = useTranslation();
  const [dsp, update] = useDsp();
  if (!dsp) return null;
  const transparent =
    !dsp.eqEnabled && !dsp.crossfeedEnabled && !(dsp.widthEnabled && dsp.width !== 1) && !dsp.limiterEnabled;

  return (
    <div className="flex h-full flex-col gap-2">
      <div className="text-[11px] text-white/45">
        {transparent ? t("dsp.transparent") : t("dsp.flow")}
      </div>
      <Reorder.Group axis="y" values={dsp.order} onReorder={(order) => update({ order })} className="space-y-1.5">
        {dsp.order.map((stage) => {
          const key = ENABLE_KEY[stage];
          const on = dsp[key] as boolean;
          return (
            <Reorder.Item
              key={stage}
              value={stage}
              transition={springs.sheet}
              whileDrag={{ scale: 1.03, boxShadow: "0 10px 30px rgba(0,0,0,.4)" }}
              className={`rounded-xl p-2.5 ${on ? "bg-white/12" : "bg-white/5"}`}
            >
              <div className="flex items-center gap-2">
                <GripVertical size={14} className="cursor-grab text-white/30" />
                <div className="flex-1">
                  <div className="text-[13px] font-semibold">{t(`dsp.stage.${stage}.name`)}</div>
                  <div className="text-[11px] text-white/45">{t(`dsp.stage.${stage}.desc`)}</div>
                </div>
                <Toggle on={on} onChange={(v) => update({ [key]: v } as Partial<DspSettings>)} />
              </div>
              {on && stage === "crossfeed" && (
                <div className="mt-2 space-y-1 pl-6">
                  <Param label={t("dsp.level")} value={dsp.crossfeedLevelDb} min={-18} max={-2} step={0.5} unit="dB" onChange={(v) => update({ crossfeedLevelDb: v })} />
                  <Param label={t("dsp.cutoff")} value={dsp.crossfeedCutoff} min={300} max={2000} step={10} unit="Hz" onChange={(v) => update({ crossfeedCutoff: v })} />
                </div>
              )}
              {on && stage === "width" && (
                <div className="mt-2 pl-6">
                  <Param label={t("dsp.width")} value={dsp.width * 100} min={0} max={200} step={1} unit="%" onChange={(v) => update({ width: v / 100 })} />
                </div>
              )}
              {on && stage === "limiter" && (
                <div className="mt-2 space-y-1 pl-6">
                  <Param label={t("dsp.ceiling")} value={dsp.limiterThresholdDb} min={-12} max={0} step={0.1} unit="dB" onChange={(v) => update({ limiterThresholdDb: v })} />
                  <Param label={t("dsp.release")} value={dsp.limiterReleaseMs} min={5} max={500} step={1} unit="ms" onChange={(v) => update({ limiterReleaseMs: v })} />
                </div>
              )}
            </Reorder.Item>
          );
        })}
      </Reorder.Group>
    </div>
  );
}
