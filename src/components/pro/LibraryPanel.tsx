import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { FolderPlus, ListPlus, Loader2, Music, Play, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { fmtTime, isHiRes } from "../../lib/format";
import { springs } from "../../lib/springs";
import type { Track } from "../../lib/types";
import { trackRows, type TrackRow } from "../../lib/stateSync";
import { useElementSize } from "../../lib/useElementSize";
import { useNowPlaying, usePlayer } from "../../store/player";
import { confirmDialog, promptDialog } from "../Dialog";
import { openTrackMenu, openTrackMenuFromKeyboard } from "../TrackMenu";
import { Draggable, Droppable, dragTracks, isTracks, useDropTarget } from "../../lib/dnd";

const ROW = 30;

/** Fixed-row-height windowing: only the visible rows are in the DOM (100k tracks is fine). */
function VirtualList({
  items,
  render,
}: {
  items: TrackRow[];
  render: (t: TrackRow, i: number) => React.ReactNode;
}) {
  const [top, setTop] = useState(0);
  const [ref, { h: height }] = useElementSize({ w: 600, h: 400 });
  const start = Math.max(0, Math.floor(top / ROW) - 8);
  const end = Math.min(items.length, Math.ceil((top + height) / ROW) + 8);
  return (
    <div
      ref={ref}
      role="listbox"
      aria-multiselectable="true"
      onKeyDown={(e) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        const row = (e.target as HTMLElement).closest<HTMLElement>("[data-row-index]");
        if (!row) return;
        e.preventDefault(); e.stopPropagation();
        const current = Number(row.dataset.rowIndex);
        const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
          : Math.max(0, Math.min(items.length - 1, current + (e.key === "ArrowDown" ? 1 : -1)));
        const list = e.currentTarget;
        if (next * ROW < list.scrollTop) list.scrollTop = next * ROW;
        else if ((next + 1) * ROW > list.scrollTop + list.clientHeight) list.scrollTop = (next + 1) * ROW - list.clientHeight;
        setTop(list.scrollTop);
        requestAnimationFrame(() => list.querySelector<HTMLElement>(`[data-row-index="${next}"]`)?.focus());
      }}
      onScroll={(e) => setTop(e.currentTarget.scrollTop)}
      className="scroll-thin relative min-h-0 flex-1 overflow-y-auto"
    >
      <div style={{ height: items.length * ROW, position: "relative" }}>
        {items.slice(start, end).map((t, k) => (
          <div key={t.key} style={{ position: "absolute", top: (start + k) * ROW, left: 0, right: 0, height: ROW }}>
            {render(t, start + k)}
          </div>
        ))}
      </div>
    </div>
  );
}

const COLS = "grid-cols-[1fr_1fr_0.8fr_56px_44px] @max-[520px]:grid-cols-[1fr_0.8fr_44px]";

export function LibraryPanel() {
  const { t } = useTranslation();
  const library = usePlayer((s) => s.library);
  const playlists = usePlayer((s) => s.playlists);
  const scanning = usePlayer((s) => s.scanning);
  const importFolder = usePlayer((s) => s.importFolder);
  const createPlaylist = usePlayer((s) => s.createPlaylist);
  const renamePlaylist = usePlayer((s) => s.renamePlaylist);
  const deletePlaylist = usePlayer((s) => s.deletePlaylist);
  const removeFolder = usePlayer((s) => s.removeFolder);
  const addToPlaylist = usePlayer((s) => s.addToPlaylist);
  const now = useNowPlaying();
  const [q, setQ] = useState("");
  const [view, setView] = useState<string>("library");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const playlist = playlists.find((p) => p.id === view);
  const source = useMemo(() => trackRows(view === "library" ? library.tracks : playlist?.tracks ?? [], playlist), [view, library.tracks, playlist]);
  useEffect(() => setSelected(new Set()), [view]);
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return source;
    return source.filter(({ track: t }) =>
      `${t.title} ${t.artist} ${t.album} ${t.albumArtist} ${t.genre ?? ""}`.toLowerCase().includes(needle),
    );
  }, [source, q]);

  const newPlaylist = (tracks: Track[] = []) =>
    createPlaylist(t("library.defaultPlaylistName", { n: playlists.length + 1 }), tracks);
  const rename = async (id: string, current: string) => {
    const name = await promptDialog({ title: t("library.renamePlaylist"), placeholder: t("library.playlistName"), initial: current });
    if (name) renamePlaylist(id, name);
  };
  const remove = async (id: string, name: string) => {
    const ok = await confirmDialog({
      title: t("library.deletePlaylist"),
      message: t("library.deleteConfirm", { name }),
      confirmLabel: t("common.delete"),
      destructive: true,
    });
    if (!ok) return;
    deletePlaylist(id);
    if (view === id) setView("library");
  };
  const createTarget = useDropTarget(isTracks, (p) => isTracks(p) && setView(newPlaylist(p.tracks)));
  const selectedTracks = (row: TrackRow) => selected.has(row.key)
    ? items.filter((x) => selected.has(x.key)).map((x) => x.track) : [row.track];
  const playItems = items.map((row) => row.track);

  return (
    // Container query: when the panel itself is narrow, the sidebar stacks above the list
    // and the list drops its secondary columns.
    <div className="@container h-full">
    <div className="flex h-full min-h-[320px] gap-3 @max-[520px]:flex-col">
      {/* Sidebar: sources + playlists (drop targets) */}
      <div className="scroll-thin flex w-40 shrink-0 flex-col gap-0.5 overflow-y-auto text-[12px] @max-[520px]:max-h-32 @max-[520px]:w-full">
        <button
          onClick={() => setView("library")}
          className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-left ${view === "library" ? "bg-white/15" : "hover:bg-white/8"}`}
        >
          <Music size={13} /> {t("library.library")} <span className="ml-auto text-white/40">{library.tracks.length}</span>
        </button>
        <div className="mt-2 flex items-center justify-between px-2 text-[10px] font-semibold uppercase tracking-wider text-white/40">
          {t("library.playlists")}
          <button onClick={() => newPlaylist()} className="hover:text-white" title={t("library.newPlaylistTip")}>
            <Plus size={13} />
          </button>
        </div>
        <AnimatePresence initial={false}>
          {playlists.map((p) => (
            <Droppable key={p.id} accepts={isTracks} onDrop={(d) => isTracks(d) && addToPlaylist(p.id, d.tracks)}>
              {({ targetProps, over }) => (
            <motion.div
              {...targetProps}
              layout
              initial={{ opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0, scale: over ? 1.04 : 1 }}
              exit={{ opacity: 0, height: 0 }}
              transition={springs.press}
              onClick={() => setView(p.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); setView(p.id); }
                if (e.key === "F2") { e.preventDefault(); rename(p.id, p.name); }
              }}
              onDoubleClick={() => rename(p.id, p.name)}
              className={`group flex cursor-default items-center gap-2 rounded-lg px-2 py-1.5 ${
                view === p.id ? "bg-white/15" : over ? "bg-[var(--color-accent)]/30" : "hover:bg-white/8"
              }`}
            >
              <span className="flex-1 truncate">{p.name}</span>
              <span className="text-white/40 group-hover:hidden">{p.tracks.length}</span>
              <button
                className="hidden text-white/50 hover:text-white group-hover:block"
                title={t("common.delete")}
                onClick={(e) => {
                  e.stopPropagation();
                  remove(p.id, p.name);
                }}
              >
                <Trash2 size={12} />
              </button>
            </motion.div>
              )}
            </Droppable>
          ))}
        </AnimatePresence>
        <div
          {...createTarget.targetProps}
          className={`mt-1 rounded-lg border border-dashed px-2 py-2 text-center text-[11px] transition-colors ${
            createTarget.over ? "border-white/70 bg-[var(--color-accent)]/25 text-white" : "border-white/15 text-white/35"
          }`}
        >
          {t("library.dropToCreate")}
        </div>
        <div className="mt-3 px-2 text-[10px] font-semibold uppercase tracking-wider text-white/40">{t("library.folders")}</div>
        {library.folders.map((f) => (
          <div key={f} className="group flex items-center gap-1 px-2 py-1 text-[11px] text-white/55" title={f}>
            <span className="flex-1 truncate">{f.split(/[\\/]/).pop()}</span>
            <button className="hidden hover:text-white group-hover:block" onClick={() => removeFolder(f)}>
              <X size={12} />
            </button>
          </div>
        ))}
        <div className="flex gap-1 px-1">
          <button onClick={() => importFolder()} className="flex flex-1 items-center justify-center gap-1 rounded-lg bg-white/10 py-1.5 hover:bg-white/20">
            {scanning ? <Loader2 size={13} className="animate-spin" /> : <FolderPlus size={13} />}
            {scanning ? t("library.scanning") : t("library.add")}
          </button>
          <button onClick={() => usePlayer.getState().rescan()} className="rounded-lg bg-white/10 px-2 hover:bg-white/20" title={t("library.rescan")}>
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {/* Track list */}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-white/10 px-2 py-1">
            <Search size={13} className="text-white/40" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("library.search")}
              className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-white/35"
            />
          </div>
          <button
            onClick={() => items.length && api.playTracks(playItems, 0)}
            className="flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[12px] font-semibold text-black"
          >
            <Play size={12} fill="currentColor" /> {t("library.play")}
          </button>
          <button onClick={() => items.length && api.enqueue(playItems)} className="rounded-lg bg-white/10 px-2 py-1 hover:bg-white/20" title={t("library.addAllToQueue")}>
            <ListPlus size={14} />
          </button>
        </div>
        <div className={`grid ${COLS} gap-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-white/35`}>
          <span>{t("library.col.title")}</span>
          <span>{t("library.col.artist")}</span>
          <span className="@max-[520px]:hidden">{t("library.col.album")}</span>
          <span className="@max-[520px]:hidden">{t("library.col.format")}</span>
          <span className="text-right">{t("library.col.time")}</span>
        </div>
        {items.length === 0 ? (
          <div className="grid flex-1 place-items-center text-center text-[13px] text-white/35">
            {view === "library" ? t("library.emptyLibrary") : t("library.emptyPlaylist")}
          </div>
        ) : (
          <VirtualList
            items={items}
            render={(row, i) => {
              const tr = row.track;
              const cur = now?.track.id === tr.id;
              const sel = selected.has(row.key);
              return (
                <Draggable make={() => dragTracks(selectedTracks(row))}>
                  {(onPointerDown) => (
                <div
                  onPointerDown={onPointerDown}
                  role="option"
                  tabIndex={0}
                  aria-selected={sel}
                  data-row-index={i}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void api.playTracks(playItems, i); }
                    else if (e.key === " ") {
                      e.preventDefault(); e.stopPropagation();
                      setSelected((old) => {
                        const next = new Set(e.ctrlKey || e.metaKey ? old : []);
                        if (old.has(row.key)) next.delete(row.key); else next.add(row.key);
                        return next;
                      });
                    } else openTrackMenuFromKeyboard(e, selectedTracks(row), view !== "library" ? { id: view, entryId: row.key } : undefined);
                  }}
                  onClick={(e) => {
                    const s = new Set(e.ctrlKey || e.metaKey ? selected : []);
                    if (s.has(row.key)) s.delete(row.key);
                    else s.add(row.key);
                    setSelected(s);
                  }}
                  onDoubleClick={() => api.playTracks(playItems, i)}
                  onContextMenu={(e) =>
                    openTrackMenu(
                      e,
                      selectedTracks(row),
                      // A stable entry ID survives filters, duplicates and edits in
                      // other windows while the context menu remains open.
                      view !== "library" && !(selected.has(row.key) && selected.size > 1)
                        ? { id: view, entryId: row.key }
                        : undefined,
                    )
                  }
                  title={t("library.rowTip")}
                  className={`grid h-full cursor-default ${COLS} items-center gap-2 rounded-md px-2 text-[12px] ${
                    sel ? "bg-[var(--color-accent)]/30" : i % 2 ? "bg-white/[0.03]" : ""
                  } hover:bg-white/10`}
                >
                  <span className={`truncate ${cur ? "font-semibold text-[var(--color-accent-2)]" : ""}`}>
                    {tr.trackNo ? <span className="tabular mr-1.5 text-white/35">{tr.trackNo}</span> : null}
                    {tr.title}
                  </span>
                  <span className="truncate text-white/60">{tr.artist}</span>
                  <span className="truncate text-white/50 @max-[520px]:hidden">{tr.album}</span>
                  <span className={`truncate text-[10px] font-semibold @max-[520px]:hidden ${isHiRes(tr) ? "text-amber-200/80" : "text-white/45"}`}>
                    {tr.format}
                    {tr.cue ? " ·cue" : ""}
                  </span>
                  <span className="tabular text-right text-white/45">{fmtTime(tr.duration)}</span>
                </div>
                  )}
                </Draggable>
              );
            }}
          />
        )}
      </div>
    </div>
    </div>
  );
}
