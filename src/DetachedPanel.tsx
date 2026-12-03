import { useEffect } from "react";
import { X } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTranslation } from "react-i18next";
import { DialogHost } from "./components/Dialog";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { DragGhost } from "./lib/dnd";
import { Toast } from "./components/Toast";
import { TrackMenuHost } from "./components/TrackMenu";
import { usePlayer, type PanelId } from "./store/player";
import { PANELS } from "./components/pro/panels";

/** A Pro panel living in its own always-on-top window (opened via `open_panel`). */
export function DetachedPanel({ id }: { id: PanelId }) {
  const { t } = useTranslation();
  const init = usePlayer((s) => s.init);
  useEffect(() => {
    init();
  }, []);
  const panel = PANELS[id];
  if (!panel) return null;
  const { Component } = panel;
  const title = t(`pro.panel.${id}`);
  return (
    <div className="relative flex h-full flex-col bg-black/35 p-2">
      <div data-tauri-drag-region className="flex h-7 items-center justify-between px-1">
        <span data-tauri-drag-region className="text-[11px] font-semibold uppercase tracking-wider text-white/55">
          {title}
        </span>
        <button onClick={() => getCurrentWindow().close()} className="text-white/40 hover:text-white">
          <X size={14} />
        </button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-auto p-1">
        <ErrorBoundary name={`panel-${id}`}>
          <Component />
        </ErrorBoundary>
      </div>
      <DialogHost />
      <DragGhost />
      <Toast />
      <TrackMenuHost />
    </div>
  );
}
