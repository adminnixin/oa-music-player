import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Globe, Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LANGUAGES, setLanguage } from "../i18n";
import { springs } from "../lib/springs";
import { usePlayer } from "../store/player";
import { AppIcon } from "./AboutModal";
import { Squircle } from "./Squircle";
import { useModalFocus } from "../lib/useModalFocus";

/** "OA Music" in the title bar: opens a floating menu with language and About. */
export function BrandMenu() {
  const { t, i18n } = useTranslation();
  const setStore = usePlayer((s) => s.set);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useModalFocus(open, menu, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={root} className="relative" style={{ WebkitAppRegion: "no-drag" } as never}>
      <motion.button
        ref={trigger}
        onClick={() => setOpen(!open)}
        whileHover={{ backgroundColor: "rgba(255,255,255,0.1)" }}
        whileTap={{ scale: 0.94 }}
        transition={springs.press}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1 text-[12px] font-semibold ${open ? "bg-white/10 text-white" : "text-white/70"}`}
      >
        <AppIcon size={16} />
        {t("title.brand")}
        <motion.span animate={{ rotate: open ? 180 : 0 }} transition={springs.press}>
          <ChevronDown size={12} className="opacity-60" />
        </motion.span>
      </motion.button>

      <AnimatePresence>
        {open && (
          <Squircle
            ref={menu}
            tabIndex={-1}
            onKeyDown={(e) => {
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault(); e.stopPropagation();
              const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
            }}
            radius={16}
            role="menu"
            initial={{ opacity: 0, scale: 0.9, y: -6, filter: "blur(6px)" }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.94, y: -4, filter: "blur(4px)" }}
            transition={springs.sheet}
            className="glass-strong absolute left-0 top-9 z-50 w-56 origin-top-left p-1.5 text-[13px]"
          >
            <div className="flex items-center gap-1.5 px-2 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/45">
              <Globe size={12} /> {t("brand.language")}
            </div>
            {LANGUAGES.map((l, i) => {
              const active = i18n.resolvedLanguage === l.code;
              return (
                <motion.button
                  key={l.code}
                  role="menuitemradio"
                  aria-checked={active}
                  initial={{ opacity: 0, x: -6 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ ...springs.sheet, delay: 0.02 * i }}
                  onClick={() => setLanguage(l.code)}
                  className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left ${
                    active ? "bg-white/15" : "hover:bg-white/10"
                  }`}
                >
                  <span lang={l.code}>{l.native}</span>
                  {active && <Check size={14} className="text-[var(--color-accent-2)]" />}
                </motion.button>
              );
            })}
            <div className="mx-2 my-1.5 h-px bg-white/10" />
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                requestAnimationFrame(() => {
                  trigger.current?.focus();
                  setStore({ aboutOpen: true });
                });
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-white/10"
            >
              <Info size={14} className="text-white/60" />
              {t("brand.about")}
            </button>
          </Squircle>
        )}
      </AnimatePresence>
    </div>
  );
}
