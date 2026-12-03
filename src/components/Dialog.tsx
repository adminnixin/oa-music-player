import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useTranslation } from "react-i18next";
import { springs } from "../lib/springs";
import { Squircle } from "./Squircle";
import { useModalFocus } from "../lib/useModalFocus";

/**
 * In-app replacement for window.prompt / window.confirm. Native dialogs block the
 * WebView2 thread (and can freeze the Tauri window), so these render as a spring-animated
 * sheet and resolve a promise instead:
 *
 *   const name = await promptDialog({ title, initial });   // string | null
 *   const ok = await confirmDialog({ title, message });     // boolean
 */
interface DialogRequest {
  /** Focus to return to once the dialog closes. */
  returnFocus?: HTMLElement | null;
  kind: "prompt" | "confirm";
  title: string;
  message?: string;
  placeholder?: string;
  initial?: string;
  confirmLabel?: string;
  destructive?: boolean;
  resolve: (v: string | boolean | null) => void;
}

const useDialogs = create<{ current: DialogRequest | null }>(() => ({ current: null }));

function open(req: Omit<DialogRequest, "resolve">) {
  return new Promise<string | boolean | null>((resolve) => {
    // A new dialog replaces (and cancels) any open one.
    const prev = useDialogs.getState().current;
    prev?.resolve(prev.kind === "confirm" ? false : null);
    const returnFocus = prev?.returnFocus ?? (document.activeElement as HTMLElement | null);
    useDialogs.setState({ current: { ...req, resolve, returnFocus } });
  });
}

export const promptDialog = (o: { title: string; message?: string; placeholder?: string; initial?: string; confirmLabel?: string }) =>
  open({ kind: "prompt", ...o }) as Promise<string | null>;

export const confirmDialog = (o: { title: string; message?: string; confirmLabel?: string; destructive?: boolean }) =>
  open({ kind: "confirm", ...o }) as Promise<boolean>;

export function DialogHost() {
  const req = useDialogs((s) => s.current);
  const { t } = useTranslation();
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const sheet = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!req) return;
    setValue(req.initial ?? "");
    // focus after the sheet starts animating in
    const id = requestAnimationFrame(() => input.current?.select());
    return () => cancelAnimationFrame(id);
  }, [req]);

  const close = (result: string | boolean | null) => {
    req?.resolve(result);
    useDialogs.setState({ current: null });
    requestAnimationFrame(() => req?.returnFocus?.isConnected && req.returnFocus.focus());
  };
  useModalFocus(!!req, sheet, () => close(req?.kind === "confirm" ? false : null));
  // Keep Tab inside the dialog while it is open.
  const trapTab = (e: React.KeyboardEvent) => {
    const els = sheet.current?.querySelectorAll<HTMLElement>("input, button:not(:disabled)");
    if (!els?.length) return;
    const first = els[0];
    const last = els[els.length - 1];
    const inside = sheet.current!.contains(document.activeElement);
    if (e.shiftKey && (document.activeElement === first || !inside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
      e.preventDefault();
      first.focus();
    }
  };
  const submit = () => {
    if (!req) return;
    if (req.kind === "confirm") close(true);
    else if (value.trim()) close(value.trim());
  };

  return (
    <AnimatePresence>
      {req && (
        <motion.div
          key="dialog"
          className="fixed inset-0 z-[100] grid place-items-center bg-black/30"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onPointerDown={(e) => e.target === e.currentTarget && close(req.kind === "confirm" ? false : null)}
          onKeyDown={(e) => {
            // Nothing typed in a dialog reaches the player's window-level shortcuts.
            e.stopPropagation();
            if (e.key === "Escape") close(req.kind === "confirm" ? false : null);
            else if (e.key === "Tab") trapTab(e);
            // Enter on a focused button activates that button (e.g. Cancel), not Save.
            else if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") submit();
          }}
        >
          <Squircle
            ref={sheet}
            tabIndex={-1}
            radius={22}
            role="dialog"
            aria-modal="true"
            aria-label={req.title}
            initial={{ opacity: 0, scale: 0.86, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.92, y: 8 }}
            transition={springs.sheet}
            className="glass-strong w-[320px] p-5 text-center"
          >
            <div className="text-[15px] font-semibold">{req.title}</div>
            {req.message && <div className="mt-1.5 text-[13px] leading-snug text-white/65">{req.message}</div>}
            {req.kind === "prompt" && (
              <input
                ref={input}
                autoFocus
                value={value}
                placeholder={req.placeholder}
                onChange={(e) => setValue(e.target.value)}
                className="mt-4 w-full rounded-xl bg-white/10 px-3 py-2 text-[14px] outline-none ring-[var(--color-accent)]/60 placeholder:text-white/35 focus:ring-2"
              />
            )}
            <div className="mt-5 grid grid-cols-2 gap-2">
              <motion.button
                whileTap={{ scale: 0.95 }}
                transition={springs.press}
                onClick={() => close(req.kind === "confirm" ? false : null)}
                className="rounded-xl bg-white/10 py-2 text-[13px] font-medium hover:bg-white/15"
              >
                {t("common.cancel")}
              </motion.button>
              <motion.button
                whileTap={{ scale: 0.95 }}
                transition={springs.press}
                autoFocus={req.kind === "confirm"}
                disabled={req.kind === "prompt" && !value.trim()}
                onClick={submit}
                className={`rounded-xl py-2 text-[13px] font-semibold disabled:opacity-40 ${
                  req.destructive ? "bg-[#ff3b30] text-white" : "bg-white text-black"
                }`}
              >
                {req.confirmLabel ?? t("common.save")}
              </motion.button>
            </div>
          </Squircle>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
