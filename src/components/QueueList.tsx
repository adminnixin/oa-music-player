import { AnimatePresence, Reorder, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { GripVertical, ListX, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { isTracks, useDropTarget } from "../lib/dnd";
import { fmtTime } from "../lib/format";
import { springs } from "../lib/springs";
import type { QueueItem } from "../lib/types";
import { useNowPlaying, usePlayer } from "../store/player";
import { Artwork } from "./Artwork";
import { openTrackMenu, openTrackMenuFromKeyboard } from "./TrackMenu";

// Stable fallback: a fresh `[]` from a Zustand selector would re-render forever.
const NO_ITEMS: QueueItem[] = [];

/**
 * Drag-to-reorder queue. Local order updates instantly; the engine is told on drop.
 * `clickToPlay` plays on single click (drawer); otherwise double-click (Studio panel).
 */
export function QueueList({
  dense = false,
  numbered = false,
  clickToPlay = false,
}: {
  dense?: boolean;
  numbered?: boolean;
  clickToPlay?: boolean;
}) {
  const { t } = useTranslation();
  const queue = usePlayer((s) => s.snap?.queue ?? NO_ITEMS);
  const now = useNowPlaying();
  const [items, setItems] = useState<QueueItem[]>(queue);
  const [dragging, setDragging] = useState(false);
  const { targetProps, over: dropHot } = useDropTarget(isTracks, (p) => isTracks(p) && api.enqueue(p.tracks, false));
  // A reorder drag ends with a click event; don't let it trigger playback.
  const justDragged = useRef(false);

  useEffect(() => {
    if (!dragging) setItems(queue);
  }, [queue, dragging]);

  const commit = (dragged: QueueItem) => {
    const from = queue.findIndex((q) => q.qid === dragged.qid);
    const to = items.findIndex((q) => q.qid === dragged.qid);
    if (from >= 0 && to >= 0 && from !== to) api.queueMove(from, to);
    setDragging(false);
    justDragged.current = true;
    setTimeout(() => (justDragged.current = false), 50);
  };

  return (
    <div
      className={`flex h-full min-h-0 flex-col rounded-2xl transition-colors ${dropHot ? "bg-white/10 ring-2 ring-white/30" : ""}`}
      {...targetProps}
    >
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-xs font-semibold uppercase tracking-wider text-white/50">{t("queue.upNext", { count: queue.length })}</span>
        {queue.length > 0 && (
          <button onClick={() => api.queueClear()} className="text-white/45 hover:text-white" title={t("queue.clear")}>
            <ListX size={15} />
          </button>
        )}
      </div>
      {queue.length === 0 && (
        <div className="grid flex-1 place-items-center text-center text-sm text-white/35">
          {t("queue.empty")}
          <br />
          {t("queue.emptyHint")}
        </div>
      )}
      <Reorder.Group axis="y" values={items} onReorder={setItems} className="scroll-thin min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-1">
        <AnimatePresence initial={false}>
          {items.map((item, i) => {
            const current = item.qid === now?.qid;
            const play = () => !justDragged.current && api.playQid(item.qid);
            return (
              <Reorder.Item
                key={item.qid}
                value={item}
                tabIndex={0}
                aria-current={current ? "true" : undefined}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); play(); }
                  else if (e.key === "Delete") { e.preventDefault(); e.stopPropagation(); void api.queueRemove(item.qid); }
                  else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault(); e.stopPropagation();
                    const delta = e.key === "ArrowDown" ? 1 : -1;
                    if (e.altKey && i + delta >= 0 && i + delta < items.length) void api.queueMove(i, i + delta);
                    else (delta > 0 ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling as HTMLElement | null)?.scrollIntoView({ block: "nearest" });
                    if (!e.altKey) ((delta > 0 ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null)?.focus();
                  } else openTrackMenuFromKeyboard(e, [item.track]);
                }}
                onDragStart={() => setDragging(true)}
                onDragEnd={() => commit(item)}
                initial={{ opacity: 0, x: -12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: 20, height: 0 }}
                transition={springs.sheet}
                whileDrag={{ scale: 1.03, boxShadow: "0 12px 30px rgba(0,0,0,.45)", zIndex: 5 }}
                className={`group flex cursor-default items-center gap-2 rounded-xl px-2 ${dense ? "py-1" : "py-1.5"} ${
                  current ? "bg-white/15" : "hover:bg-white/8"
                }`}
                onClick={clickToPlay ? play : undefined}
                onContextMenu={(e) => openTrackMenu(e, [item.track])}
                onDoubleClick={clickToPlay ? undefined : play}
              >
                <GripVertical size={14} className="shrink-0 cursor-grab text-white/25 group-hover:text-white/50" />
                {numbered && (
                  <span className={`tabular w-5 shrink-0 text-right text-[11px] ${current ? "text-[var(--color-accent-2)]" : "text-white/35"}`}>
                    {current ? <EqBars /> : i + 1}
                  </span>
                )}
                {!dense && <Artwork path={item.track.path} size={34} radius={7} playing />}
                <div className="min-w-0 flex-1">
                  <div className={`truncate text-[13px] font-medium ${current ? "text-[var(--color-accent-2)]" : ""}`}>{item.track.title}</div>
                  <div className="truncate text-[11px] text-white/50">{item.track.artist}</div>
                </div>
                <span className="tabular text-[11px] text-white/40">{fmtTime(item.track.duration)}</span>
                <motion.button
                  whileTap={{ scale: 0.8 }}
                  title={t("common.remove")}
                  onClick={(e) => {
                    e.stopPropagation();
                    api.queueRemove(item.qid);
                  }}
                  className="text-white/0 group-hover:text-white/50 group-focus-within:text-white/50 focus:text-white hover:!text-white"
                >
                  <X size={14} />
                </motion.button>
              </Reorder.Item>
            );
          })}
        </AnimatePresence>
      </Reorder.Group>
    </div>
  );
}

/** Tiny animated "now playing" bars shown in place of the track number. */
function EqBars() {
  const playing = usePlayer((s) => s.snap?.state === "playing");
  return (
    <span className="inline-flex h-3 items-end justify-end gap-[2px]">
      {[0, 1, 2].map((i) => (
        <motion.span
          key={i}
          className="w-[2px] rounded-full bg-current"
          animate={playing ? { height: ["30%", "100%", "50%", "80%", "30%"] } : { height: "30%" }}
          transition={playing ? { duration: 0.9 + i * 0.15, repeat: Infinity, ease: "easeInOut" } : springs.press}
        />
      ))}
    </span>
  );
}
