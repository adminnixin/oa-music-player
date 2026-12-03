import { AnimatePresence, motion } from "motion/react";
import { useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  Disc3,
  FileAudio,
  FolderPlus,
  ListMusic,
  Loader2,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  UploadCloud,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { fmtTime } from "../../lib/format";
import { springs } from "../../lib/springs";
import type { Playlist, Track } from "../../lib/types";
import { useNowPlaying, usePlayer, type DrawerTab } from "../../store/player";
import { Artwork } from "../Artwork";
import { confirmDialog, promptDialog } from "../Dialog";
import { QueueList } from "../QueueList";
import { Draggable, Droppable, dragTracks, isTracks, useDropTarget } from "../../lib/dnd";
import { Squircle } from "../Squircle";
import { openTrackMenu, openTrackMenuFromKeyboard } from "../TrackMenu";
import { useNarrow } from "../../lib/useNarrow";

export const DRAWER_WIDTH = 304;

/**
 * Listen-mode sidebar. Slides in with a spring and is made of the same `.glass` material
 * as the rest of the UI, so it follows the live transparency settings (--glass-alpha,
 * --glass-blur) and whatever native Mica/Acrylic backdrop is active.
 */
export function LeftDrawer() {
  const open = usePlayer((s) => s.sidebarOpen);
  // Narrow windows: float over the player instead of squeezing it.
  const narrow = useNarrow();
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.aside
          key="drawer"
          initial={{ x: -DRAWER_WIDTH - 24, opacity: 0, width: 0, marginRight: 0 }}
          animate={{ x: 0, opacity: 1, width: DRAWER_WIDTH, marginRight: 0 }}
          exit={{ x: -DRAWER_WIDTH - 24, opacity: 0, width: 0 }}
          transition={springs.sheet}
          className={`z-20 flex min-h-0 shrink-0 flex-col pb-6 pl-3 ${narrow ? "absolute bottom-0 left-0 top-0 !z-40" : "relative"}`}
        >
          <Squircle radius={22} className="glass flex min-h-0 flex-1 flex-col gap-3 p-3" style={{ width: DRAWER_WIDTH - 12 }}>
            <DrawerBody />
          </Squircle>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}

function DrawerBody() {
  const { t } = useTranslation();
  const tab = usePlayer((s) => s.drawerTab);
  const setTab = usePlayer((s) => s.setDrawerTab);
  const importFolder = usePlayer((s) => s.importFolder);
  const importFiles = usePlayer((s) => s.importFiles);
  const scanning = usePlayer((s) => s.scanning);
  const osDrop = usePlayer((s) => s.osDrop);
  // The zone takes OS file drops (routed by App) and in-app track drags alike.
  const zone = useDropTarget(isTracks, (p) => isTracks(p) && api.enqueue(p.tracks));
  const zoneHot = osDrop === "queue" || zone.over;
  const tabs: { id: DrawerTab; icon: React.ReactNode }[] = [
    { id: "queue", icon: <ListMusic size={13} /> },
    { id: "playlists", icon: <Disc3 size={13} /> },
    { id: "library", icon: <FileAudio size={13} /> },
  ];

  return (
    <>
      {/* Quick import */}
      <div className="grid grid-cols-2 gap-2">
        <motion.button
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.95 }}
          transition={springs.press}
          onClick={() => importFolder()}
          className="flex items-center justify-center gap-1.5 rounded-xl bg-gradient-to-br from-[#ff5f6d] to-[#fa2d6e] px-2 py-2 text-[12px] font-semibold text-white shadow-[0_8px_24px_-8px_rgba(250,45,110,0.7)]"
        >
          {scanning ? <Loader2 size={14} className="animate-spin" /> : <FolderPlus size={14} />}
          {scanning ? t("drawer.scanning") : t("drawer.importFolder")}
        </motion.button>
        <motion.button
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.95 }}
          transition={springs.press}
          onClick={() => importFiles()}
          className="flex items-center justify-center gap-1.5 rounded-xl bg-white/12 px-2 py-2 text-[12px] font-semibold hover:bg-white/20"
        >
          <FileAudio size={14} />
          {t("drawer.addFiles")}
        </motion.button>
      </div>

      {/* OS drops over this zone are routed to the queue by App's drop handler. */}
      <motion.div
        data-drop-target="queue"
        {...zone.targetProps}
        animate={{
          scale: zoneHot ? 1.03 : 1,
          borderColor: zoneHot ? "rgba(255,255,255,0.8)" : "rgba(255,255,255,0.16)",
          backgroundColor: zoneHot ? "rgba(250,45,110,0.22)" : "rgba(255,255,255,0.03)",
        }}
        transition={springs.press}
        className="flex items-center gap-3 rounded-xl border border-dashed px-3 py-2.5"
      >
        <motion.span animate={{ y: zoneHot ? -3 : 0 }} transition={springs.press}>
          <UploadCloud size={20} className="text-white/60" />
        </motion.span>
        <div className="min-w-0">
          <div className="truncate text-[12px] font-medium text-white/80">{t("drawer.dropzone")}</div>
          <div className="truncate text-[11px] text-white/45">{t("drawer.dropzoneHint")}</div>
        </div>
      </motion.div>

      {/* Tabs */}
      <div className="relative grid grid-cols-3 rounded-xl bg-black/20 p-0.5 text-[12px] font-medium">
        {tabs.map((x) => (
          <button
            key={x.id}
            onClick={() => setTab(x.id)}
            className={`relative z-10 flex items-center justify-center gap-1 rounded-[10px] py-1.5 transition-colors ${
              tab === x.id ? "text-white" : "text-white/55 hover:text-white/80"
            }`}
          >
            {tab === x.id && (
              <motion.span layoutId="drawer-tab" transition={springs.press} className="absolute inset-0 -z-10 rounded-[10px] bg-white/18" />
            )}
            {x.icon}
            <span className="truncate">{t(`drawer.tabs.${x.id}`)}</span>
          </button>
        ))}
      </div>

      <div className="relative min-h-0 flex-1">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={tab}
            initial={{ opacity: 0, x: 16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -16 }}
            transition={springs.sheet}
            className="absolute inset-0 flex flex-col"
          >
            {tab === "queue" && <QueueList dense numbered clickToPlay />}
            {tab === "playlists" && <PlaylistsTab />}
            {tab === "library" && <LibraryTab />}
          </motion.div>
        </AnimatePresence>
      </div>
    </>
  );
}

function TrackRow({
  track,
  index,
  onPlay,
  dragTracks: getDragTracks,
  onContextMenu,
  playlist,
}: {
  track: Track;
  index: number;
  onPlay: () => void;
  dragTracks?: () => Track[];
  onContextMenu?: (e: React.MouseEvent) => void;
  playlist?: { id: string; entryId: string };
}) {
  const now = useNowPlaying();
  const current = now?.track.id === track.id;
  return (
    <Draggable make={() => dragTracks(getDragTracks ? getDragTracks() : [track])}>
      {(onPointerDown) => (
    <div
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onPlay(); }
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault(); e.stopPropagation();
          const row = e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
          (row as HTMLElement | null)?.focus();
        } else openTrackMenuFromKeyboard(e, [track], playlist);
      }}
      onPointerDown={onPointerDown}
      onClick={onPlay}
      onContextMenu={onContextMenu ?? ((e) => openTrackMenu(e, [track]))}
      className={`group flex h-[34px] cursor-default items-center gap-2 rounded-lg px-2 ${current ? "bg-white/15" : "hover:bg-white/10"}`}
    >
      <span className="tabular w-5 shrink-0 text-right text-[11px] text-white/35 group-hover:hidden">{index}</span>
      <Play size={11} fill="currentColor" className="hidden w-5 shrink-0 text-white/80 group-hover:block" />
      <div className="min-w-0 flex-1">
        <div className={`truncate text-[12.5px] leading-tight ${current ? "font-semibold text-[var(--color-accent-2)]" : ""}`}>{track.title}</div>
        <div className="truncate text-[10.5px] leading-tight text-white/45">{track.artist}</div>
      </div>
      <span className="tabular text-[11px] text-white/40">{fmtTime(track.duration)}</span>
    </div>
      )}
    </Draggable>
  );
}

function PlaylistsTab() {
  const { t } = useTranslation();
  const playlists = usePlayer((s) => s.playlists);
  const createPlaylist = usePlayer((s) => s.createPlaylist);
  const renamePlaylist = usePlayer((s) => s.renamePlaylist);
  const deletePlaylist = usePlayer((s) => s.deletePlaylist);
  const addToPlaylist = usePlayer((s) => s.addToPlaylist);
  const [openId, setOpenId] = useState<string | null>(null);
  const newTarget = useDropTarget(isTracks, (p) => isTracks(p) && create(p.tracks));
  const opened = playlists.find((p) => p.id === openId);

  const create = async (tracks: Track[] = []) => {
    const name = await promptDialog({
      title: t("library.newPlaylistTitle"),
      placeholder: t("library.playlistName"),
      initial: t("library.defaultPlaylistName", { n: playlists.length + 1 }),
      confirmLabel: t("common.create"),
    });
    if (name) createPlaylist(name, tracks);
  };
  const rename = async (p: Playlist) => {
    const name = await promptDialog({ title: t("library.renamePlaylist"), placeholder: t("library.playlistName"), initial: p.name });
    if (name) renamePlaylist(p.id, name);
  };
  const remove = async (p: Playlist) => {
    const ok = await confirmDialog({
      title: t("library.deletePlaylist"),
      message: t("library.deleteConfirm", { name: p.name }),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (ok) {
      deletePlaylist(p.id);
      if (openId === p.id) setOpenId(null);
    }
  };

  if (opened) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="mb-2 flex items-center gap-1">
          <button onClick={() => setOpenId(null)} className="flex items-center gap-0.5 rounded-lg px-1 py-1 text-[12px] text-white/60 hover:text-white">
            <ChevronLeft size={15} /> {t("drawer.back")}
          </button>
          <div className="min-w-0 flex-1 truncate text-center text-[13px] font-semibold">{opened.name}</div>
          <button
            disabled={!opened.tracks.length}
            onClick={() => api.playTracks(opened.tracks, 0)}
            className="flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-[11px] font-semibold text-black disabled:opacity-40"
          >
            <Play size={10} fill="currentColor" /> {t("drawer.playAll")}
          </button>
        </div>
        {opened.tracks.length === 0 ? (
          <div className="grid flex-1 place-items-center px-4 text-center text-[12px] text-white/40">{t("library.emptyPlaylist")}</div>
        ) : (
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
            {opened.tracks.map((tr, i) => (
              <TrackRow
                key={opened.entryIds[i]}
                track={tr}
                index={i + 1}
                onPlay={() => api.playTracks(opened.tracks, i)}
                playlist={{ id: opened.id, entryId: opened.entryIds[i] }}
                onContextMenu={(e) => openTrackMenu(e, [tr], { id: opened.id, entryId: opened.entryIds[i] })}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <motion.button
        whileTap={{ scale: 0.97 }}
        transition={springs.press}
        onClick={() => create()}
        {...newTarget.targetProps}
        className={`mb-2 flex items-center gap-2 rounded-xl px-2.5 py-2 text-[12.5px] font-medium ${
          newTarget.over ? "bg-[var(--color-accent)]/30" : "bg-white/8 hover:bg-white/14"
        }`}
      >
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-white/15">
          <Plus size={15} />
        </span>
        {t("drawer.newPlaylist")}
      </motion.button>
      {playlists.length === 0 && <div className="py-6 text-center text-[12px] text-white/40">{t("drawer.emptyPlaylists")}</div>}
      <div className="scroll-thin min-h-0 flex-1 space-y-0.5 overflow-y-auto">
        <AnimatePresence initial={false}>
          {playlists.map((p) => (
            <Droppable key={p.id} accepts={isTracks} onDrop={(d) => isTracks(d) && addToPlaylist(p.id, d.tracks)}>
              {({ targetProps, over }) => (
            <motion.div
              {...targetProps}
              layout
              initial={{ opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0, scale: over ? 1.03 : 1 }}
              exit={{ opacity: 0, x: -20, height: 0 }}
              transition={springs.sheet}
              onClick={() => setOpenId(p.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault(); e.stopPropagation(); setOpenId(p.id);
                }
              }}
              className={`group flex cursor-default items-center gap-2.5 rounded-xl px-2 py-1.5 ${
                over ? "bg-[var(--color-accent)]/30" : "hover:bg-white/10"
              }`}
            >
              {p.tracks[0] ? (
                <Artwork path={p.tracks[0].path} size={32} radius={7} />
              ) : (
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-gradient-to-br from-white/20 to-white/5">
                  <ListMusic size={14} className="text-white/60" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12.5px] font-medium">{p.name}</div>
                <div className="text-[10.5px] text-white/45">{t("drawer.trackCount", { count: p.tracks.length })}</div>
              </div>
              <div className="flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                <button
                  title={t("drawer.playAll")}
                  disabled={!p.tracks.length}
                  onClick={(e) => {
                    e.stopPropagation();
                    api.playTracks(p.tracks, 0);
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/60 hover:bg-white/15 hover:text-white"
                >
                  <Play size={11} fill="currentColor" />
                </button>
                <button
                  title={t("common.rename")}
                  onClick={(e) => {
                    e.stopPropagation();
                    rename(p);
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/60 hover:bg-white/15 hover:text-white"
                >
                  <Pencil size={11} />
                </button>
                <button
                  title={t("common.delete")}
                  onClick={(e) => {
                    e.stopPropagation();
                    remove(p);
                  }}
                  className="grid h-6 w-6 place-items-center rounded-md text-white/60 hover:bg-red-500/30 hover:text-white"
                >
                  <Trash2 size={11} />
                </button>
              </div>
            </motion.div>
              )}
            </Droppable>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}

type Row = { kind: "album"; key: string; title: string; artist: string; path: string; tracks: Track[] } | { kind: "track"; key: string; track: Track; album: Track[]; index: number };
const HEADER_H = 52;
const TRACK_H = 34;

/** Library grouped by album, windowed so very large libraries stay smooth. */
function LibraryTab() {
  const { t } = useTranslation();
  const tracks = usePlayer((s) => s.library.tracks);
  const [q, setQ] = useState("");
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(500);
  const box = useRef<HTMLDivElement>(null);

  const { rows, offsets, total } = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = needle
      ? tracks.filter((x) => `${x.title} ${x.artist} ${x.album}`.toLowerCase().includes(needle))
      : tracks;
    const albums = new Map<string, Track[]>();
    for (const tr of list) {
      const k = `${tr.albumArtist}\u0000${tr.album}`;
      const a = albums.get(k);
      if (a) a.push(tr);
      else albums.set(k, [tr]);
    }
    const rows: Row[] = [];
    for (const [k, album] of albums) {
      rows.push({ kind: "album", key: k, title: album[0].album || "—", artist: album[0].albumArtist || album[0].artist, path: album[0].path, tracks: album });
      album.forEach((track, i) => rows.push({ kind: "track", key: `${k}#${track.id}`, track, album, index: track.trackNo ?? i + 1 }));
    }
    const offsets: number[] = [];
    let y = 0;
    for (const r of rows) {
      offsets.push(y);
      y += r.kind === "album" ? HEADER_H : TRACK_H;
    }
    return { rows, offsets, total: y };
  }, [tracks, q]);

  // binary search for the first visible row
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= top) lo = mid;
    else hi = mid - 1;
  }
  const start = Math.max(0, lo - 4);
  let end = start;
  while (end < rows.length && offsets[end] < top + height + 200) end++;

  if (tracks.length === 0) {
    return <div className="grid flex-1 place-items-center px-6 text-center text-[12px] leading-relaxed text-white/45">{t("drawer.emptyLibrary")}</div>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center gap-2 rounded-lg bg-white/10 px-2 py-1">
        <Search size={13} className="text-white/40" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("library.search")}
          className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-white/35"
        />
      </div>
      <div
        ref={(el) => {
          box.current = el;
          if (el && el.clientHeight && el.clientHeight !== height) requestAnimationFrame(() => setHeight(el.clientHeight));
        }}
        onScroll={(e) => setTop(e.currentTarget.scrollTop)}
        className="scroll-thin relative min-h-0 flex-1 overflow-y-auto"
      >
        <div style={{ height: total, position: "relative" }}>
          {rows.slice(start, end).map((r, k) => {
            const y = offsets[start + k];
            if (r.kind === "album") {
              return (
                <Draggable key={r.key} make={() => dragTracks(r.tracks)}>
                  {(onPointerDown) => (
                <div
                  onPointerDown={onPointerDown}
                  style={{ position: "absolute", top: y, left: 0, right: 0, height: HEADER_H }}
                  className="group flex cursor-default items-center gap-2.5 px-1 pt-2"
                >
                  <Artwork path={r.path} size={38} radius={8} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12.5px] font-semibold">{r.title}</div>
                    <div className="truncate text-[11px] text-white/50">{r.artist}</div>
                  </div>
                  <button
                    title={t("drawer.playAll")}
                    onClick={() => api.playTracks(r.tracks, 0)}
                    className="grid h-7 w-7 place-items-center rounded-full bg-white/0 text-white/0 transition-colors group-hover:bg-white group-hover:text-black"
                  >
                    <Play size={12} fill="currentColor" className="translate-x-[1px]" />
                  </button>
                </div>
                  )}
                </Draggable>
              );
            }
            return (
              <div key={r.key} style={{ position: "absolute", top: y, left: 0, right: 0, height: TRACK_H }}>
                <TrackRow track={r.track} index={r.index} onPlay={() => api.playTracks(r.album, r.album.indexOf(r.track))} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
