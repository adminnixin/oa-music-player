import { AnimatePresence, motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { useRef } from "react";
import { useModalFocus } from "../lib/useModalFocus";
import { springs } from "../lib/springs";
import type { NativeEffect } from "../lib/appearance";
import { defaultAppearance } from "../lib/appearance";
import { usePlayer } from "../store/player";
import { Squircle } from "./Squircle";

function Row({
  label,
  value,
  min,
  max,
  step,
  fmt,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  fmt: (v: number) => string;
  onChange: (v: number) => void;
}) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <label className="block">
      <div className="mb-0.5 flex justify-between text-[12px]">
        <span className="text-white/75">{label}</span>
        <span className="tabular text-white/45">{fmt(value)}</span>
      </div>
      <input
        type="range"
        className="slider w-full"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ ["--fill" as string]: `${pct}%` }}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  );
}

/**
 * Transparency controller. Each slider writes a CSS custom property on :root (see
 * lib/appearance.ts), so the change is applied on the very next frame.
 */
export function AppearancePanel() {
  const { t } = useTranslation();
  const open = usePlayer((s) => s.appearanceOpen);
  const a = usePlayer((s) => s.appearance);
  const setA = usePlayer((s) => s.setAppearance);
  const set = usePlayer((s) => s.set);
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const effects: NativeEffect[] = ["mica", "acrylic", "tabbed", "blur", "none"];
  const panel = useRef<HTMLDivElement>(null);
  useModalFocus(open, panel, () => set({ appearanceOpen: false }));

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className="fixed inset-0 z-40"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => set({ appearanceOpen: false })}
          />
          <Squircle
            ref={panel}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-label={t("appearance.title")}
            radius={20}
            initial={{ opacity: 0, scale: 0.9, y: -12, filter: "blur(8px)" }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.92, y: -8, filter: "blur(6px)" }}
            transition={springs.sheet}
            className="glass-strong fixed right-3 top-12 z-50 w-72 origin-top-right space-y-3 p-4"
          >
            <div className="text-sm font-semibold">{t("appearance.title")}</div>
            <Row label={t("appearance.windowOpacity")} value={a.windowAlpha} min={0} max={1} step={0.01} fmt={pct} onChange={(v) => setA({ windowAlpha: v })} />
            <Row label={t("appearance.glassOpacity")} value={a.glassAlpha} min={0} max={0.6} step={0.01} fmt={pct} onChange={(v) => setA({ glassAlpha: v })} />
            <Row label={t("appearance.glassBlur")} value={a.glassBlur} min={0} max={80} step={1} fmt={(v) => `${v}px`} onChange={(v) => setA({ glassBlur: v })} />
            <Row label={t("appearance.backgroundBlur")} value={a.meshBlur} min={0} max={120} step={1} fmt={(v) => `${v}px`} onChange={(v) => setA({ meshBlur: v })} />
            <Row label={t("appearance.controlsOpacity")} value={a.uiAlpha} min={0.3} max={1} step={0.01} fmt={pct} onChange={(v) => setA({ uiAlpha: v })} />
            <div>
              <div className="mb-1 text-[12px] text-white/75">{t("appearance.nativeMaterial")}</div>
              <div className="grid grid-cols-5 gap-1">
                {effects.map((e) => (
                  <button
                    key={e}
                    onClick={() => setA({ effect: e })}
                    className={`truncate rounded-lg px-0.5 py-1 text-[11px] transition-colors ${
                      a.effect === e ? "bg-white text-black" : "bg-white/10 text-white/70 hover:bg-white/20"
                    }`}
                  >
                    {t(`appearance.effects.${e}`)}
                  </button>
                ))}
              </div>
            </div>
            <label className="flex items-center justify-between text-[12px] text-white/75">
              {t("appearance.animateBackground")}
              <input
                type="checkbox"
                checked={a.animateBackground}
                onChange={(e) => setA({ animateBackground: e.target.checked })}
                className="accent-[var(--color-accent)]"
              />
            </label>
            <button onClick={() => setA(defaultAppearance)} className="w-full rounded-lg bg-white/10 py-1.5 text-[12px] hover:bg-white/20">
              {t("common.reset")}
            </button>
          </Squircle>
        </>
      )}
    </AnimatePresence>
  );
}
