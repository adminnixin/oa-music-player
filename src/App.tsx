import { errorText } from "./lib/errors";
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from "motion/react";
import { useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useTranslation } from "react-i18next";
import i18n from "./i18n";
import { api, artUrl, isTauri } from "./lib/api";
import { livePosition } from "./lib/analysis";
import { extractPalette, fallbackPalette } from "./lib/palette";
import { springs, viewVariants } from "./lib/springs";
import { useNowPlaying, usePlayer } from "./store/player";
import { AboutModal } from "./components/AboutModal";
import { AppearancePanel } from "./components/AppearancePanel";
import { DialogHost } from "./components/Dialog";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { DragGhost } from "./lib/dnd";
import { MeshBackground } from "./components/MeshBackground";
import { MinimalView } from "./components/minimal/MinimalView";
import { ProView } from "./components/pro/ProView";
import { TitleBar } from "./components/TitleBar";
import { Toast } from "./components/Toast";
import { TrackMenuHost } from "./components/TrackMenu";

/** Keep the mesh gradient in sync with the audible track's artwork. */
function usePaletteSync() {
  const now = useNowPlaying();
  const setPalette = usePlayer((s) => s.setPalette);
  useEffect(() => {
    if (!now || !isTauri) {
      setPalette(fallbackPalette);
      return;
    }
    let alive = true;
    extractPalette(artUrl(now.track.path)).then((p) => alive && setPalette(p));
    return () => {
      alive = false;
    };
  }, [now?.track.path]);
}

/**
 * Files or folders dropped from the OS. Over the drawer dropzone they are queued; anywhere
 * else they play now (Shift queues instead). Tauri reports the cursor in physical pixels.
 */
function useOsDrop() {
  const [over, setOver] = useState(false);
  const targetAt = (pos: { x: number; y: number }) => {
    const dpr = window.devicePixelRatio || 1;
    const el = document.elementFromPoint(pos.x / dpr, pos.y / dpr);
    return el?.closest("[data-drop-target=queue]") ? "queue" : "play";
  };
  useEffect(() => {
    if (!isTauri) return;
    let shift = false;
    const key = (e: KeyboardEvent) => (shift = e.shiftKey);
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", key);
    const un = getCurrentWebview().onDragDropEvent(async (e) => {
      const p = e.payload;
      if (p.type === "enter" || p.type === "over") {
        setOver(true);
        const target = targetAt(p.position);
        if (usePlayer.getState().osDrop !== target) usePlayer.setState({ osDrop: target });
      } else if (p.type === "leave") {
        setOver(false);
        usePlayer.setState({ osDrop: null });
      } else if (p.type === "drop") {
        setOver(false);
        const toQueue = shift || targetAt(p.position) === "queue";
        usePlayer.setState({ osDrop: null });
        try {
          const tracks = await api.scanPaths(p.paths);
          if (!tracks.length) return usePlayer.getState().notify(i18n.t("notice.noAudio"), "info");
          await (toQueue ? api.enqueue(tracks) : api.playTracks(tracks, 0));
        } catch (e) {
          usePlayer.getState().notify(i18n.t("notice.importFailed", { error: errorText(e) }));
        }
      }
    });
    return () => {
      un.then((f) => f());
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", key);
    };
  }, []);
  return over;
}

function useShortcuts() {
  const setMode = usePlayer((s) => s.setMode);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      const tag = el.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || el.isContentEditable) return;
      if (el.closest?.("[role=dialog], [role=menu]")) return;
      // A keyboard-focused control keeps Space/Enter for itself (native button behaviour);
      // after a mouse click (no focus ring) Space still means play/pause.
      if ((e.code === "Space" || e.key === "Enter") && el !== document.body && el.matches(":focus-visible")) return;
      const s = usePlayer.getState();
      const playing = s.snap?.state === "playing";
      if (e.code === "Space") {
        e.preventDefault();
        api.toggle();
      } else if (e.key === "ArrowRight" && e.ctrlKey) api.next();
      else if (e.key === "ArrowLeft" && e.ctrlKey) api.prev();
      else if (e.key === "ArrowRight") api.seek(livePosition(playing) + 5);
      else if (e.key === "ArrowLeft") api.seek(Math.max(0, livePosition(playing) - 5));
      else if (e.key === "ArrowUp") api.setVolume(Math.min(1, (s.snap?.volume ?? 0.8) + 0.05));
      else if (e.key === "ArrowDown") api.setVolume(Math.max(0, (s.snap?.volume ?? 0.8) - 0.05));
      else if (e.key === "1" && e.ctrlKey) setMode("minimal");
      else if (e.key === "2" && e.ctrlKey) setMode("pro");
      else if (e.key.toLowerCase() === "m" && e.ctrlKey) setMode(s.mode === "pro" ? "minimal" : "pro");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** Playback errors (missing file, device failure) surface in both modes, not only Studio. */
function useErrorNotices() {
  const error = usePlayer((s) => s.snap?.error ?? null);
  useEffect(() => {
    if (error) usePlayer.getState().notify(errorText(error));
  }, [error?.code, error?.detail]);
}

export default function App() {
  const { t } = useTranslation();
  const mode = usePlayer((s) => s.mode);
  const osDrop = usePlayer((s) => s.osDrop);
  const init = usePlayer((s) => s.init);
  useEffect(() => {
    init();
  }, []);
  usePaletteSync();
  useShortcuts();
  useErrorNotices();
  const dropping = useOsDrop();

  return (
    <MotionConfig transition={springs.morph}>
      <div className="grain relative flex h-full flex-col overflow-hidden">
        <MeshBackground />
        <TitleBar />
        {/* Mode switch: the artwork (layoutId="artwork") morphs between layouts as a shared
            element; the rest of the outgoing view fades out while the incoming view's pieces
            rise in on one staggered spring (see viewVariants/itemVariants). popLayout takes the
            outgoing view out of flow so both can overlap. Audio lives in Rust, so none of
            this can interrupt playback. */}
        <LayoutGroup>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.div
              key={mode}
              variants={viewVariants}
              initial="enter"
              animate="show"
              exit="exit"
              className="flex min-h-0 flex-1 flex-col"
            >
              <ErrorBoundary name={mode}>{mode === "minimal" ? <MinimalView /> : <ProView />}</ErrorBoundary>
            </motion.div>
          </AnimatePresence>
        </LayoutGroup>
        <AppearancePanel />
        <AboutModal />
        <DialogHost />
        <DragGhost />
        <Toast />
        <TrackMenuHost />
        <AnimatePresence>
          {dropping && osDrop !== "queue" && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="pointer-events-none absolute inset-3 z-50 grid place-items-center rounded-[28px] border-2 border-dashed border-white/50 bg-black/30 backdrop-blur-md"
            >
              <motion.div initial={{ scale: 0.9 }} animate={{ scale: 1 }} transition={springs.press} className="text-center">
                <div className="text-2xl font-bold">{t("drop.title")}</div>
                <div className="text-sm text-white/60">{t("drop.hint")}</div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}
