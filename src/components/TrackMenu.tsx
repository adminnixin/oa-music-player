import { AnimatePresence, motion } from "motion/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { ArrowDown, ArrowUp, FolderOpen, ListEnd, ListMusic, ListStart, Play, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, isTauri } from "../lib/api";
import { springs } from "../lib/springs";
import type { Track } from "../lib/types";
import { usePlayer } from "../store/player";

/**
 * Right-click menu for tracks, shared by every track list. Opening it never changes the
 * queue by itself; each action is explicit. `playlist` adds the in-playlist actions
 * (move, remove) for the entry at `index`, which identifies duplicates individually.
 */
interface MenuRequest {
  x: number;
  y: number;
  tracks: Track[];
  playlist?: { id: string; entryId: string };
  returnFocus: HTMLElement | null;
}

const useMenu = create<{ req: MenuRequest | null }>(() => ({ req: null }));

export function openTrackMenu(e: React.MouseEvent, tracks: Track[], playlist?: MenuRequest["playlist"]) {
  e.preventDefault();
  e.stopPropagation();
  if (tracks.length) useMenu.setState({ req: { x: e.clientX, y: e.clientY, tracks, playlist, returnFocus: e.currentTarget as HTMLElement } });
}

export function openTrackMenuFromKeyboard(e: React.KeyboardEvent, tracks: Track[], playlist?: MenuRequest["playlist"]) {
  if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
  e.preventDefault(); e.stopPropagation();
  const target = e.currentTarget as HTMLElement;
  const r = target.getBoundingClientRect();
  if (tracks.length) useMenu.setState({ req: { x: r.left, y: r.bottom, tracks, playlist, returnFocus: target } });
}

const close = () => {
  const target = useMenu.getState().req?.returnFocus;
  useMenu.setState({ req: null });
  if (target?.isConnected) target.focus();
};

export function TrackMenuHost() {
  const { t } = useTranslation();
  const req = useMenu((s) => s.req);
  const playlists = usePlayer((s) => s.playlists);
  const addToPlaylist = usePlayer((s) => s.addToPlaylist);
  const removeFromPlaylist = usePlayer((s) => s.removeFromPlaylist);
  const movePlaylistTrack = usePlayer((s) => s.movePlaylistTrack);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });

  // Keep the menu inside the window.
  useLayoutEffect(() => {
    if (!req || !box.current) return;
    const r = box.current.getBoundingClientRect();
    setPos({
      x: Math.max(8, Math.min(req.x, innerWidth - r.width - 8)),
      y: Math.max(8, Math.min(req.y, innerHeight - r.height - 8)),
    });
    // Focus once the enter animation has mounted it, for arrow-key navigation.
    const id = setTimeout(() => box.current?.querySelector<HTMLButtonElement>("button")?.focus());
    return () => clearTimeout(id);
  }, [req]);

  useEffect(() => {
    if (!req) return;
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && close();
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [req]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); return close(); }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(box.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  const act = (fn: () => unknown) => () => {
    close();
    fn();
  };
  const tracks = req?.tracks ?? [];
  const pl = req?.playlist && playlists.find((p) => p.id === req.playlist!.id);
  const entryIndex = pl ? pl.entryIds.indexOf(req!.playlist!.entryId) : -1;
  const Item = ({ icon, label, onClick, danger = false, disabled = false }: { icon: React.ReactNode; label: string; onClick: () => void; danger?: boolean; disabled?: boolean }) => (
    <button
      role="menuitem"
      disabled={disabled}
      onClick={act(onClick)}
      className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left outline-none disabled:opacity-35 ${
        danger ? "hover:bg-red-500/30 focus:bg-red-500/30" : "hover:bg-white/12 focus:bg-white/12"
      }`}
    >
      <span className="grid w-4 place-items-center text-white/60">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
  const Sep = () => <div className="my-1 h-px bg-white/10" />;

  return (
    <AnimatePresence>
      {req && (
        <motion.div
          ref={box}
          role="menu"
          key="track-menu"
          initial={{ opacity: 0, scale: 0.94 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.1 } }}
          transition={springs.press}
          onKeyDown={onKeyDown}
          onContextMenu={(e) => e.preventDefault()}
          style={{ left: pos.x, top: pos.y }}
          className="glass-strong fixed z-[90] w-56 origin-top-left rounded-xl p-1.5 text-[12.5px] shadow-2xl"
        >
          <div className="truncate px-2.5 pb-1 pt-0.5 text-[11px] text-white/45">
            {tracks.length === 1 ? tracks[0].title : t("drawer.trackCount", { count: tracks.length })}
          </div>
          <Item icon={<Play size={13} />} label={t("menu.playNow")} onClick={() => api.playTracks(tracks, 0)} />
          <Item icon={<ListStart size={14} />} label={t("menu.playNext")} onClick={() => api.enqueue(tracks, true)} />
          <Item icon={<ListEnd size={14} />} label={t("menu.addToQueue")} onClick={() => api.enqueue(tracks, false)} />
          {playlists.filter((p) => p.id !== pl?.id).length > 0 && (
            <>
              <Sep />
              <div className="px-2.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-white/40">{t("menu.addToPlaylist")}</div>
              <div className="scroll-thin max-h-36 overflow-y-auto">
                {playlists
                  .filter((p) => p.id !== pl?.id)
                  .map((p) => (
                    <Item key={p.id} icon={<ListMusic size={13} />} label={p.name} onClick={() => addToPlaylist(p.id, tracks)} />
                  ))}
              </div>
            </>
          )}
          {pl && req.playlist && entryIndex >= 0 && (
            <>
              <Sep />
              <Item
                icon={<ArrowUp size={13} />}
                label={t("menu.moveUp")}
                disabled={entryIndex <= 0}
                onClick={() => movePlaylistTrack(pl.id, entryIndex, entryIndex - 1)}
              />
              <Item
                icon={<ArrowDown size={13} />}
                label={t("menu.moveDown")}
                disabled={entryIndex >= pl.tracks.length - 1}
                onClick={() => movePlaylistTrack(pl.id, entryIndex, entryIndex + 1)}
              />
              <Item icon={<Trash2 size={13} />} label={t("menu.removeFromPlaylist")} danger onClick={() => removeFromPlaylist(pl.id, entryIndex)} />
            </>
          )}
          {isTauri && tracks.length === 1 && (
            <>
              <Sep />
              <Item icon={<FolderOpen size={13} />} label={t("menu.showInFolder")} onClick={() => revealItemInDir(tracks[0].path)} />
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
