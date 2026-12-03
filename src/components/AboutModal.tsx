import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { isTauri } from "../lib/api";
import { fmtRate } from "../lib/format";
import { springs } from "../lib/springs";
import { usePlayer } from "../store/player";
import { Squircle } from "./Squircle";
import { useModalFocus } from "../lib/useModalFocus";

const FEEDBACK_URL = "https://adnovel.xin";

export function AppIcon({ size = 64 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 1024 1024" aria-hidden="true">
      <defs>
        <linearGradient id="oa-icon" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ff5f6d" />
          <stop offset="0.55" stopColor="#fa2d6e" />
          <stop offset="1" stopColor="#7b2ff7" />
        </linearGradient>
      </defs>
      <path d="M512 0C860 0 1024 164 1024 512S860 1024 512 1024 0 860 0 512 164 0 512 0Z" fill="url(#oa-icon)" />
      <path d="M640 250v370a95 95 0 1 1-60-88V360l-230 50v290a95 95 0 1 1-60-88V330Z" fill="#fff" />
    </svg>
  );
}

function open(url: string) {
  if (isTauri) openUrl(url);
  else window.open(url, "_blank", "noopener");
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2 text-[13px]">
      <span className="text-white/55">{label}</span>
      <span className="min-w-0 truncate text-right">{children}</span>
    </div>
  );
}

export function AboutModal() {
  const { t } = useTranslation();
  const openState = usePlayer((s) => s.aboutOpen);
  const set = usePlayer((s) => s.set);
  const snap = usePlayer((s) => s.snap);
  const [version, setVersion] = useState("0.1.0");
  const panel = useRef<HTMLDivElement>(null);
  useModalFocus(openState, panel, () => set({ aboutOpen: false }));

  useEffect(() => {
    if (isTauri) getVersion().then(setVersion).catch(() => {});
  }, []);
  useEffect(() => {
    if (!openState) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && set({ aboutOpen: false });
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openState]);

  const out = snap?.output;
  const running = !!snap;

  return (
    <AnimatePresence>
      {openState && (
        <motion.div
          className="fixed inset-0 z-[90] grid place-items-center bg-black/35"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onPointerDown={(e) => e.target === e.currentTarget && set({ aboutOpen: false })}
        >
          <Squircle
            ref={panel}
            tabIndex={-1}
            radius={26}
            role="dialog"
            aria-modal="true"
            aria-label={t("brand.about")}
            initial={{ opacity: 0, scale: 0.85, y: 24 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.92, y: 12 }}
            transition={springs.sheet}
            className="glass-strong relative w-[360px] px-6 pb-5 pt-7"
          >
            <button
              onClick={() => set({ aboutOpen: false })}
              className="absolute right-3 top-3 grid h-7 w-7 place-items-center rounded-full bg-white/10 text-white/60 hover:bg-white/20 hover:text-white"
              aria-label={t("common.close")}
            >
              <X size={14} />
            </button>
            <div className="flex flex-col items-center text-center">
              <motion.div
                initial={{ scale: 0.6, rotate: -12 }}
                animate={{ scale: 1, rotate: 0 }}
                transition={{ ...springs.press, delay: 0.05 }}
                className="drop-shadow-[0_12px_30px_rgba(250,45,110,0.45)]"
              >
                <AppIcon size={76} />
              </motion.div>
              <div className="mt-3 text-[20px] font-bold">OA Music</div>
              <div className="text-[12px] text-white/50">{t("about.version", { version })}</div>
              <div className="mt-2 text-[13px] text-white/70">{t("about.tagline")}</div>
            </div>

            <div className="mt-5 divide-y divide-white/10 rounded-2xl bg-white/[0.06] px-4">
              <Row label={t("about.developer")}>
                <span className="font-semibold">Lithos</span>
              </Row>
              <Row label={t("about.feedback")}>
                <button
                  onClick={() => open(FEEDBACK_URL)}
                  className="inline-flex items-center gap-1 font-medium text-[var(--color-accent-2)] hover:underline"
                >
                  adnovel.xin <ExternalLink size={12} />
                </button>
              </Row>
              <Row label={t("about.engine")}>
                <span className="inline-flex items-center gap-1.5">
                  <span className={`h-2 w-2 rounded-full ${running ? "bg-[var(--color-ok)] shadow-[0_0_8px_var(--color-ok)]" : "bg-white/30"}`} />
                  {running ? t("about.engineRunning") : t("about.engineOffline")}
                </span>
              </Row>
              {out && (
                <Row label={t("about.output")}>
                  <span title={out.device}>
                    {fmtRate(out.sampleRate)} · {out.exclusive ? t("about.exclusive") : t("about.shared")}
                    {snap?.bitPerfect && <span className="ml-1.5 text-emerald-300">· {t("about.bitPerfect")}</span>}
                  </span>
                </Row>
              )}
            </div>
            <div className="mt-4 text-center text-[11px] text-white/35">{t("about.copyright", { year: new Date().getFullYear() })}</div>
          </Squircle>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
