import { AnimatePresence, motion } from "motion/react";
import { Blend, Minus, PanelLeft, PanelLeftClose, Square, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "../lib/api";
import { springs } from "../lib/springs";
import { usePlayer, type Mode } from "../store/player";
import { BrandMenu } from "./BrandMenu";
import { IconButton } from "./controls";

/** Segmented control: the selection pill is a shared layout element that springs across. */
function ModeSwitch() {
  const { t } = useTranslation();
  const mode = usePlayer((s) => s.mode);
  const setMode = usePlayer((s) => s.setMode);
  const opts: { id: Mode; label: string }[] = [
    { id: "minimal", label: t("title.listen") },
    { id: "pro", label: t("title.studio") },
  ];
  return (
    <div className="glass relative mx-1 flex shrink-0 whitespace-nowrap rounded-full p-0.5 text-[12px] font-semibold" style={{ WebkitAppRegion: "no-drag" } as never}>
      {opts.map((o) => (
        <button
          key={o.id}
          onClick={() => setMode(o.id)}
          className={`relative z-10 rounded-full px-3 py-1 transition-colors ${mode === o.id ? "text-black" : "text-white/70 hover:text-white"}`}
        >
          {mode === o.id && (
            <motion.span layoutId="mode-pill" transition={springs.press} className="absolute inset-0 -z-10 rounded-full bg-white" />
          )}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function TitleBar() {
  const { t } = useTranslation();
  const set = usePlayer((s) => s.set);
  const appearanceOpen = usePlayer((s) => s.appearanceOpen);
  const mode = usePlayer((s) => s.mode);
  const sidebarOpen = usePlayer((s) => s.sidebarOpen);
  const setSidebar = usePlayer((s) => s.setSidebar);
  const win = isTauri ? getCurrentWindow() : null;

  return (
    <div data-tauri-drag-region className="chrome relative z-40 flex h-11 shrink-0 items-center justify-between px-2">
      <div data-tauri-drag-region className="flex min-w-0 flex-1 basis-0 items-center gap-0.5">
        {/* The sidebar toggle belongs to Listen mode; Studio has its own Library panel. */}
        <AnimatePresence initial={false}>
          {mode === "minimal" && (
            <motion.div
              initial={{ opacity: 0, scale: 0.6, width: 0 }}
              animate={{ opacity: 1, scale: 1, width: 32 }}
              exit={{ opacity: 0, scale: 0.6, width: 0 }}
              transition={springs.press}
            >
              <IconButton size={30} title={t("title.toggleSidebar")} active={sidebarOpen} onClick={() => setSidebar(!sidebarOpen)}>
                {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeft size={16} />}
              </IconButton>
            </motion.div>
          )}
        </AnimatePresence>
        <BrandMenu />
      </div>
      <ModeSwitch />
      <div className="flex min-w-0 flex-1 basis-0 items-center justify-end gap-0.5">
        <IconButton size={30} title={t("title.transparency")} active={appearanceOpen} onClick={() => set({ appearanceOpen: !appearanceOpen })}>
          <Blend size={15} />
        </IconButton>
        <IconButton size={30} title={t("common.minimize")} onClick={() => win?.minimize()}>
          <Minus size={15} />
        </IconButton>
        <IconButton size={30} title={t("common.maximize")} onClick={() => win?.toggleMaximize()}>
          <Square size={12} />
        </IconButton>
        <IconButton size={30} title={t("common.close")} onClick={() => win?.close()} className="hover:!bg-[#e81123]">
          <X size={15} />
        </IconButton>
      </div>
    </div>
  );
}
