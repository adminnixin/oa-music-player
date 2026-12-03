import { AnimatePresence, motion } from "motion/react";
import { useEffect } from "react";
import { AlertTriangle, Info, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { springs } from "../lib/springs";
import { usePlayer } from "../store/player";

/**
 * One notice at a time, bottom-center, shared by both modes and detached panels.
 * Info notices fade on their own; errors stay until dismissed or acted on.
 */
export function Toast() {
  const { t } = useTranslation();
  const notice = usePlayer((s) => s.notice);
  const dismiss = usePlayer((s) => s.dismissNotice);
  useEffect(() => {
    if (!notice || notice.kind !== "info") return;
    const id = setTimeout(() => dismiss(notice.id), 4000);
    return () => clearTimeout(id);
  }, [notice]);
  const Icon = notice?.kind === "error" ? AlertTriangle : Info;
  return (
    <div className="pointer-events-none absolute inset-x-3 bottom-3 z-[60] flex justify-center">
      <AnimatePresence>
        {notice && (
          <motion.div
            key={notice.id}
            role={notice.kind === "error" ? "alert" : "status"}
            initial={{ opacity: 0, y: 16, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={springs.press}
            className="glass-strong pointer-events-auto flex max-w-[min(520px,100%)] items-start gap-2.5 rounded-2xl px-3.5 py-2.5 text-[13px] shadow-xl"
          >
            <Icon size={16} className={`mt-0.5 shrink-0 ${notice.kind === "error" ? "text-red-300" : "text-white/70"}`} />
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            {notice.action && (
              <button
                onClick={() => {
                  dismiss(notice.id);
                  notice.action!.run();
                }}
                className="shrink-0 rounded-lg bg-white/15 px-2 py-0.5 font-medium hover:bg-white/25"
              >
                {notice.action.label}
              </button>
            )}
            <button onClick={() => dismiss(notice.id)} className="shrink-0 text-white/50 hover:text-white" aria-label={t("common.close")}>
              <X size={14} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
