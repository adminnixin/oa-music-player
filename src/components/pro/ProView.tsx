import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { EyeOff, GripHorizontal, LayoutGrid, PictureInPicture2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Draggable, Droppable } from "../../lib/dnd";
import { itemVariants, springs } from "../../lib/springs";
import { ALL_PANELS, useNowPlaying, usePlayer, type PanelId } from "../../store/player";
import { Artwork } from "../Artwork";
import { IconButton, Scrubber, Transport, VolumeSlider } from "../controls";
import { TrackMeta } from "../minimal/MinimalView";
import { Squircle } from "../Squircle";
import { PANELS } from "./panels";
import { useNarrow } from "../../lib/useNarrow";

/**
 * Studio mode: a modular grid of glass panels.
 *  - drag a panel by its header onto another to swap them (pointer DnD, see lib/dnd.tsx;
 *    positions spring via `layout`)
 *  - hide panels, restore them from the layout menu
 *  - detach a panel into its own always-on-top window
 */
export function ProView() {
  const { t } = useTranslation();
  const now = useNowPlaying();
  const playing = usePlayer((s) => s.snap?.state === "playing");
  const order = usePlayer((s) => s.panels);
  const hidden = usePlayer((s) => s.hiddenPanels);
  const setPanels = usePlayer((s) => s.setPanels);
  const togglePanel = usePlayer((s) => s.togglePanel);
  const [menu, setMenu] = useState(false);
  const narrow = useNarrow();

  const swap = (a: PanelId, b: PanelId) => {
    if (a === b) return;
    const next = [...order];
    const ia = next.indexOf(a);
    const ib = next.indexOf(b);
    [next[ia], next[ib]] = [next[ib], next[ia]];
    setPanels(next);
  };
  const visible = order.filter((p) => !hidden.includes(p));

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4">
      {/* Now-playing strip: artwork/meta/transport/scrubber are the same shared elements as Listen mode */}
      {/* Narrow windows wrap the strip: meta + transport on top, scrubber + volume below. */}
      <Squircle radius={20} className={`glass chrome flex items-center p-3 ${narrow ? "flex-wrap gap-x-3 gap-y-2" : "gap-4"}`} variants={itemVariants}>
        <Artwork layoutId="artwork" path={now?.track.path} size={narrow ? 48 : 64} radius={12} playing={playing} />
        <div className={narrow ? "min-w-0 flex-1" : "w-56 min-w-0"}>
          <TrackMeta align="left" />
        </div>
        <Transport size="sm" />
        <div className={narrow ? "order-last min-w-0 basis-full" : "min-w-0 flex-1"}>
          <Scrubber />
        </div>
        {!narrow && <VolumeSlider width={90} />}
        <div className="relative">
          <IconButton title={t("pro.panels")} active={menu} onClick={() => setMenu(!menu)}>
            <LayoutGrid size={17} />
          </IconButton>
          <AnimatePresence>
            {menu && (
              <motion.div
                initial={{ opacity: 0, scale: 0.9, y: -6 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.9, y: -6 }}
                transition={springs.sheet}
                className="glass-strong absolute right-0 top-11 z-30 w-48 origin-top-right rounded-2xl p-1.5"
              >
                {ALL_PANELS.map((p) => (
                  <label key={p} className="flex cursor-pointer items-center justify-between rounded-lg px-2 py-1.5 text-[12px] hover:bg-white/10">
                    {t(`pro.panel.${p}`)}
                    <input type="checkbox" checked={!hidden.includes(p)} onChange={() => togglePanel(p)} className="accent-[var(--color-accent)]" />
                  </label>
                ))}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        {narrow && (
          <div className="order-last flex basis-full justify-end">
            <VolumeSlider width={120} />
          </div>
        )}
      </Squircle>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pr-1">
        <div className="grid auto-rows-[minmax(230px,auto)] grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-3 [grid-auto-flow:dense] max-[900px]:[&>*]:!col-span-1">
          <AnimatePresence mode="popLayout">
            {visible.map((id, i) => {
              const { Component, span } = PANELS[id];
              const title = t(`pro.panel.${id}`);
              return (
                <Droppable
                  key={id}
                  accepts={(p) => p.kind === "panel" && p.id !== id}
                  onDrop={(p) => p.kind === "panel" && swap(p.id, id)}
                >
                  {({ targetProps, over }) => (
                    <Squircle
                      {...targetProps}
                      radius={20}
                      layout
                      initial={{ opacity: 0, y: 18, scale: 0.97 }}
                      animate={{ opacity: 1, y: 0, scale: over ? 0.98 : 1 }}
                      exit={{ opacity: 0, scale: 0.9, filter: "blur(8px)" }}
                      // Stagger the entrance only; reorders (layout) respond immediately.
                      transition={{ default: { ...springs.morph, delay: 0.1 + i * 0.035 }, layout: springs.morph }}
                      className={`glass flex min-w-0 flex-col p-3 ${span} ${over ? "ring-2 ring-white/40" : ""}`}
                    >
                      <Draggable make={() => ({ payload: { kind: "panel", id }, label: title })}>
                        {(onPointerDown) => (
                          <div onPointerDown={onPointerDown} className="group mb-2 flex cursor-grab items-center gap-2">
                            <GripHorizontal size={13} className="text-white/25 group-hover:text-white/60" />
                            <span className="flex-1 text-[11px] font-semibold uppercase tracking-wider text-white/55">{title}</span>
                            <button onClick={() => api.openPanel(id)} className="text-white/30 hover:text-white" title={t("pro.detach")}>
                              <PictureInPicture2 size={13} />
                            </button>
                            <button onClick={() => togglePanel(id)} className="text-white/30 hover:text-white" title={t("pro.hide")}>
                              <EyeOff size={13} />
                            </button>
                          </div>
                        )}
                      </Draggable>
                      <div className="min-h-0 flex-1">
                        <Component />
                      </div>
                    </Squircle>
                  )}
                </Droppable>
              );
            })}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
