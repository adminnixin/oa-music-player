import { AnimatePresence, motion, useMotionValue, useTransform, animate } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { FilePlus2, FolderPlus, ListMusic, MicVocal, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { isHiRes, qualityLabel } from "../../lib/format";
import { itemVariants, springs } from "../../lib/springs";
import { useNarrow } from "../../lib/useNarrow";
import { useNowPlaying, usePlayer } from "../../store/player";
import { Artwork } from "../Artwork";
import { IconButton, Scrubber, Transport, VolumeSlider } from "../controls";
import { Lyrics } from "../Lyrics";
import { QueueList } from "../QueueList";
import { Squircle } from "../Squircle";
import { LeftDrawer } from "./LeftDrawer";

export function TrackMeta({ align = "center" }: { align?: "center" | "left" }) {
  const { t: tr } = useTranslation();
  const now = useNowPlaying();
  const bitPerfect = usePlayer((s) => s.snap?.bitPerfect);
  const t = now?.track;
  return (
    <motion.div variants={itemVariants} className={`min-w-0 ${align === "center" ? "text-center" : "text-left"}`}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.div
          key={t?.id ?? "none"}
          initial={{ opacity: 0, y: 8, filter: "blur(6px)" }}
          animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
          exit={{ opacity: 0, y: -8, filter: "blur(6px)" }}
          transition={springs.sheet}
        >
          <div className="truncate text-[19px] font-bold leading-tight">{t?.title ?? tr("player.notPlaying")}</div>
          <div className="truncate text-[15px] text-white/60">
            {t ? [t.artist, t.album].filter(Boolean).join(" — ") : tr("player.dropToStart")}
          </div>
          {!t && align === "center" && <ImportButtons />}
          {t && (
            <div className={`mt-1.5 flex gap-1.5 ${align === "center" ? "justify-center" : ""}`}>
              <span className="rounded-md bg-white/12 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-white/70">
                {qualityLabel(t)}
              </span>
              {isHiRes(t) && (
                <span className="rounded-md bg-amber-300/20 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-amber-200">
                  {tr("player.hiRes")}
                </span>
              )}
              {bitPerfect && (
                <span className="rounded-md bg-emerald-400/20 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-emerald-300">
                  {tr("player.bitPerfect")}
                </span>
              )}
            </div>
          )}
        </motion.div>
      </AnimatePresence>
    </motion.div>
  );
}

function ImportButtons() {
  const { t } = useTranslation();
  const importFiles = usePlayer((s) => s.importFiles);
  const importFolder = usePlayer((s) => s.importFolder);
  const btn = "flex items-center gap-1.5 rounded-full bg-white/12 px-3 py-1.5 text-[12px] font-semibold text-white/85 hover:bg-white/20";
  return (
    <div className="mt-3 flex flex-wrap justify-center gap-2">
      <button className={btn} onClick={() => importFiles()}>
        <FilePlus2 size={14} /> {t("drawer.addFiles")}
      </button>
      <button className={btn} onClick={() => importFolder()}>
        <FolderPlus size={14} /> {t("drawer.importFolder")}
      </button>
    </div>
  );
}

/**
 * Listen mode. Gestures:
 *  - drag / two-finger swipe the artwork horizontally: previous / next track
 *  - pinch (ctrl+wheel from a trackpad) in: open the queue; out: close it
 *  - controls fade back after 3 s of stillness and reappear on hover
 */
export function MinimalView() {
  const { t } = useTranslation();
  const sidebarOpen = usePlayer((s) => s.sidebarOpen);
  const now = useNowPlaying();
  const playing = usePlayer((s) => s.snap?.state === "playing");
  const queueOpen = usePlayer((s) => s.queueOpen);
  const lyricsOpen = usePlayer((s) => s.lyricsOpen);
  const set = usePlayer((s) => s.set);
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef(0);
  const swipeAcc = useRef(0);
  const x = useMotionValue(0);
  const rotate = useTransform(x, [-300, 300], [-6, 6]);
  const narrow = useNarrow();
  // Narrow windows show lyrics/queue as an overlay that only opens on request; wide ones
  // keep the remembered column. Lyrics need a track: an empty column is just dead space.
  const [overlay, setOverlay] = useState<"queue" | "lyrics" | null>(null);
  const wide = queueOpen ? "queue" : lyricsOpen && now ? "lyrics" : null;
  const sidePanel = narrow ? overlay : wide;
  const toggleLyrics = () =>
    narrow ? setOverlay(overlay === "lyrics" ? null : "lyrics") : set({ lyricsOpen: !lyricsOpen || queueOpen, queueOpen: false });
  const toggleQueue = () => (narrow ? setOverlay(overlay === "queue" ? null : "queue") : set({ queueOpen: !queueOpen }));

  const poke = () => {
    setIdle(false);
    clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), 3000);
  };
  useEffect(() => {
    poke();
    return () => clearTimeout(idleTimer.current);
  }, []);

  const skip = (dir: 1 | -1) => {
    animate(x, dir * -420, { ...springs.sheet, velocity: dir * -800 }).then(() => {
      x.set(dir * 420);
      animate(x, 0, springs.sheet);
    });
    if (dir > 0) api.next();
    else api.prev();
  };

  const onWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey) {
      // Trackpad pinch arrives as ctrl+wheel.
      if (e.deltaY > 4 && !queueOpen) set({ queueOpen: true });
      if (e.deltaY < -4 && queueOpen) set({ queueOpen: false });
      return;
    }
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      swipeAcc.current += e.deltaX;
      if (Math.abs(swipeAcc.current) > 160) {
        skip(swipeAcc.current > 0 ? 1 : -1);
        swipeAcc.current = 0;
      }
    }
  };

  // Shrink the artwork as the drawer and side panel claim horizontal space.
  const cols = narrow ? 0 : (sidePanel ? 1 : 0) + (sidebarOpen ? 1 : 0);
  // With nothing playing the import buttons take a row, so the artwork gives up some height.
  const artSize = (now ? ["min(54vh, 46vw)", "min(46vh, 32vw)", "min(40vh, 24vw)"] : ["min(46vh, 46vw)", "min(40vh, 32vw)", "min(34vh, 24vw)"])[cols];

  return (
    <div className="relative flex min-h-0 flex-1">
      <LeftDrawer />
      <div className={`relative flex min-h-0 min-w-0 flex-1 items-stretch ${narrow ? "gap-0 px-5 pb-5" : "gap-8 px-10 pb-8"}`} onPointerMove={poke} onWheel={onWheel}>
        {/* layout="position": the column glides when the drawer or side panel opens, but its
            text is never scale-animated (full `layout` would visibly stretch the glyphs). */}
        <motion.div layout="position" transition={springs.morph} className="flex min-w-0 flex-1 flex-col items-center justify-center">
          <motion.div
            drag="x"
            dragSnapToOrigin
            dragElastic={0.35}
            style={{ x, rotate }}
            onDragEnd={(_, info) => {
              if (info.offset.x < -110 || info.velocity.x < -700) skip(1);
              else if (info.offset.x > 110 || info.velocity.x > 700) skip(-1);
            }}
            className="cursor-grab active:cursor-grabbing"
          >
            <Artwork layoutId="artwork" path={now?.track.path} size={artSize} radius={26} playing={playing} />
          </motion.div>

          {/* Idle fade is a CSS transition so the mode-switch variants flow through to each control. */}
          <div
            className={`chrome flex w-full flex-col items-center gap-3 transition-[opacity,translate] duration-700 ease-out ${narrow ? "mt-5 max-w-[420px]" : "mt-7 max-w-[min(54vh,46vw)] min-w-[260px]"}`}
            style={{ opacity: idle && playing ? 0.35 : undefined, translate: idle && playing ? "0 6px" : undefined }}
          >
            <TrackMeta />
            <motion.div variants={itemVariants} className="w-full">
              <Scrubber />
            </motion.div>
            <Transport />
            <motion.div variants={itemVariants} className="flex w-full items-center justify-between">
              <VolumeSlider width={narrow ? 110 : 140} />
              <div className="flex gap-1">
                <IconButton
                  title={t("player.lyrics")}
                  active={sidePanel === "lyrics"}
                  onClick={toggleLyrics}
                >
                  <MicVocal size={17} />
                </IconButton>
                <IconButton title={t("player.queuePinch")} active={sidePanel === "queue"} onClick={toggleQueue}>
                  <ListMusic size={18} />
                </IconButton>
              </div>
            </motion.div>
          </div>
        </motion.div>

        <AnimatePresence mode="popLayout">
          {sidePanel && (
            <motion.div
              key={sidePanel}
              initial={{ opacity: 0, x: 40, filter: "blur(10px)" }}
              animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
              exit={{ opacity: 0, x: 40, filter: "blur(10px)" }}
              transition={springs.morph}
              className={
                narrow
                  ? "glass-strong absolute inset-x-3 bottom-3 top-0 z-30 flex min-h-0 flex-col rounded-[22px] p-3"
                  : "flex min-h-0 w-[42%] max-w-[560px] flex-col py-4"
              }
            >
              {narrow && (
                <div className="flex justify-end">
                  <IconButton size={28} title={t("common.close")} onClick={() => setOverlay(null)}>
                    <X size={15} />
                  </IconButton>
                </div>
              )}
              {sidePanel === "lyrics" ? (
                <Lyrics track={now?.track ?? null} />
              ) : (
                <Squircle radius={22} className="glass min-h-0 flex-1 p-3">
                  <QueueList />
                </Squircle>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
