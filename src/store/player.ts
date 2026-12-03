import { errorText as errText } from "../lib/errors";
import { create } from "zustand";
import { api, isTauri } from "../lib/api";
import { applyAppearance, defaultAppearance, type Appearance } from "../lib/appearance";
import { bus, startAnalysis } from "../lib/analysis";
import { fallbackPalette, type RGB } from "../lib/palette";
import type { DspSettings, LibraryData, PlayerSnapshot, Playlist, PlaylistEdit, PlaylistSnapshot, QueueItem, Track } from "../lib/types";
import { reconcileDsp, type DspState } from "../lib/stateSync";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import i18n from "../i18n";

export type Mode = "minimal" | "pro";
export type DrawerTab = "queue" | "playlists" | "library";

const AUDIO_EXTENSIONS = ["flac", "wav", "aif", "aiff", "mp3", "m4a", "mp4", "aac", "ogg", "oga", "mka", "caf", "dsf", "cue"];
export type PanelId = "spectrum" | "scope" | "meters" | "eq" | "dsp" | "output" | "queue" | "library";

export const ALL_PANELS: PanelId[] = ["spectrum", "meters", "scope", "eq", "dsp", "output", "queue", "library"];

interface Prefs {
  mode: Mode;
  appearance: Appearance;
  panels: PanelId[];
  hiddenPanels: PanelId[];
  sidebarOpen: boolean;
  drawerTab: DrawerTab;
}

const PREFS_KEY = "oa.prefs.v1";
/** Event subscriptions are registered once per window; the data fetch can be retried. */
let listening: Promise<void> | null = null;
let loading: Promise<void> | null = null;
let playlistWrites = Promise.resolve();
let dspWrites = Promise.resolve();
let dspEditId = 0;

export interface Notice {
  id: number;
  kind: "error" | "info";
  text: string;
  /** Optional button, e.g. "Retry". */
  action?: { label: string; run: () => void };
}
let noticeId = 0;

/**
 * The item being heard. A track removed from the queue keeps playing to its end, so when
 * its qid is no longer in the queue the last known item is kept instead of going blank.
 */
function resolveNow(snap: PlayerSnapshot | null, audibleQid: number | null, prev: QueueItem | null): QueueItem | null {
  const qid = audibleQid ?? snap?.currentQid ?? null;
  if (qid === null || !snap) return null;
  return snap.queue.find((i) => i.qid === qid) ?? (prev?.qid === qid ? prev : null);
}



function loadPrefs(): Prefs {
  const base: Prefs = {
    mode: "minimal",
    appearance: defaultAppearance,
    panels: ALL_PANELS,
    hiddenPanels: [],
    sidebarOpen: false,
    drawerTab: "queue",
  };
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return base;
    const p = JSON.parse(raw);
    return {
      ...base,
      ...p,
      appearance: { ...defaultAppearance, ...p.appearance },
      panels: [...new Set([...(p.panels ?? []), ...ALL_PANELS])].filter((x): x is PanelId =>
        ALL_PANELS.includes(x as PanelId),
      ),
    };
  } catch {
    return base;
  }
}

function savePrefs(p: Prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable: prefs just won't persist */
  }
}

interface Store extends Prefs, DspState {
  snap: PlayerSnapshot | null;
  audibleQid: number | null;
  nowPlaying: QueueItem | null;
  library: LibraryData;
  playlists: Playlist[];
  playlistRevision: number;
  updateDsp(patch: Partial<DspSettings>): void;
  palette: RGB[];
  queueOpen: boolean;
  lyricsOpen: boolean;
  appearanceOpen: boolean;
  aboutOpen: boolean;
  scanning: boolean;
  /** Where an OS file drag is hovering: the drawer dropzone queues, anywhere else plays. */
  osDrop: "play" | "queue" | null;
  notice: Notice | null;

  init(): Promise<void>;
  notify(text: string, kind?: Notice["kind"], action?: Notice["action"]): void;
  dismissNotice(id?: number): void;
  rescan(): Promise<void>;
  setMode(m: Mode): void;
  setAppearance(a: Partial<Appearance>): void;
  setPanels(order: PanelId[]): void;
  togglePanel(id: PanelId): void;
  setPalette(p: RGB[]): void;
  set(p: Partial<Pick<Store, "queueOpen" | "lyricsOpen" | "appearanceOpen" | "aboutOpen">>): void;
  setSidebar(open: boolean): void;
  setDrawerTab(tab: DrawerTab): void;
  importFolder(): Promise<void>;
  importFiles(): Promise<void>;
  createPlaylist(name: string, tracks?: Track[]): string;
  renamePlaylist(id: string, name: string): void;
  deletePlaylist(id: string): void;
  addFolder(folder: string): Promise<void>;
  removeFolder(folder: string): Promise<void>;
  editPlaylist(edit: PlaylistEdit): Promise<void>;
  addToPlaylist(id: string, tracks: Track[]): void;
  /** Remove the entry at `index` (duplicates are separate entries). Never touches files. */
  removeFromPlaylist(id: string, index: number): void;
  movePlaylistTrack(id: string, from: number, to: number): void;
}

export const usePlayer = create<Store>((set, get) => {
  const prefs = loadPrefs();
  const acceptLibrary = (library: LibraryData) => set((s) => library.revision >= s.library.revision ? { library } : {});
  const acceptPlaylists = (saved: PlaylistSnapshot) => set((s) => saved.revision >= s.playlistRevision
    ? { playlists: saved.playlists, playlistRevision: saved.revision } : {});
  const subscribe = async () => {
    api.windowEffect(get().appearance.effect);
    // The engine only includes `queue` when it changed; otherwise keep the one we have
    // (same array reference, so queue views don't re-render on play/pause/volume).
    await listen<Omit<PlayerSnapshot, "queue"> & { queue: PlayerSnapshot["queue"] | null }>("player://state", (e) =>
      set((s) => {
        if (s.snap && e.payload.revision < s.snap.revision) return {};
        const snap = { ...e.payload, queue: e.payload.queue ?? s.snap?.queue ?? [] };
        return { snap, nowPlaying: resolveNow(snap, s.audibleQid, s.nowPlaying), ...reconcileDsp(s, snap) };
      }),
    );
    // Library/playlist edits from any window (main or detached panel) land everywhere.
    await listen<LibraryData>("library://changed", (e) => acceptLibrary(e.payload));
    await listen<PlaylistSnapshot>("playlists://changed", (e) => acceptPlaylists(e.payload));
    bus.qidListeners.add((qid) =>
      set((s) => ({ audibleQid: qid, nowPlaying: resolveNow(s.snap, qid, s.nowPlaying) })),
    );
  };
  const persist = () => {
    const { mode, appearance, panels, hiddenPanels, sidebarOpen, drawerTab } = get();
    savePrefs({ mode, appearance, panels, hiddenPanels, sidebarOpen, drawerTab });
  };
  return {
    ...prefs,
    snap: null,
    audibleQid: null,
    nowPlaying: null,
    library: { revision: -1, folders: [], tracks: [] },
    playlists: [],
    playlistRevision: -1,
    dsp: null,
    dspConfirmed: null,
    dspPending: [],
    palette: fallbackPalette,
    queueOpen: false,
    lyricsOpen: true,
    appearanceOpen: false,
    aboutOpen: false,
    scanning: false,
    osDrop: null,
    notice: null,

    async init() {
      applyAppearance(get().appearance);
      if (!isTauri) return;
      if (loading) return loading;
      loading = (async () => {
        listening ??= subscribe().catch((e) => {
          listening = null;
          throw e;
        });
        await listening;
        await startAnalysis();
        const [snap, library, playlists] = await Promise.all([api.state(), api.libraryGet(), api.playlistsGet()]);
        // Events may have arrived while we were fetching; keep whichever snapshot is newer.
        const cur = get().snap;
        let next = cur;
        if (snap && (!cur || snap.revision > cur.revision)) next = snap;
        else if (snap && cur && cur.queueRevision === snap.queueRevision) next = { ...cur, queue: snap.queue };
        set((s) => ({ snap: next, nowPlaying: resolveNow(next, s.audibleQid, s.nowPlaying), ...reconcileDsp(s, next ?? undefined) }));
        acceptLibrary(library);
        acceptPlaylists(playlists);
      })();
      try {
        await loading;
      } catch (e) {
        loading = null;
        get().notify(i18n.t("notice.initFailed", { error: errText(e) }), "error", {
          label: i18n.t("notice.retry"),
          run: () => get().init(),
        });
      }
    },
    notify(text, kind = "error", action) {
      set({ notice: { id: ++noticeId, kind, text, action } });
    },
    dismissNotice(id) {
      if (id === undefined || get().notice?.id === id) set({ notice: null });
    },
    setMode(mode) {
      set({ mode });
      persist();
    },
    setAppearance(a) {
      const appearance = { ...get().appearance, ...a };
      applyAppearance(appearance);
      if (a.effect && isTauri) api.windowEffect(a.effect);
      set({ appearance });
      persist();
    },
    setPanels(panels) {
      set({ panels });
      persist();
    },
    togglePanel(id) {
      const hidden = get().hiddenPanels;
      set({ hiddenPanels: hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id] });
      persist();
    },
    setPalette(palette) {
      set({ palette });
    },
    set(p) {
      set(p);
    },
    setSidebar(sidebarOpen) {
      set({ sidebarOpen });
      persist();
    },
    setDrawerTab(drawerTab) {
      set({ drawerTab });
      persist();
    },
    async importFolder() {
      if (!isTauri) return;
      const dir = await openDialog({ directory: true, multiple: false, title: i18n.t("library.addFolderTitle") });
      if (typeof dir === "string") await get().addFolder(dir);
    },
    async importFiles() {
      if (!isTauri) return;
      const picked = await openDialog({
        multiple: true,
        title: i18n.t("drawer.addFiles"),
        filters: [{ name: i18n.t("drawer.audioFiles"), extensions: AUDIO_EXTENSIONS }],
      });
      const paths = Array.isArray(picked) ? picked : picked ? [picked] : [];
      if (!paths.length) return;
      set({ scanning: true });
      try {
        const tracks = await api.scanPaths(paths);
        if (!tracks.length) {
          get().notify(i18n.t("notice.noAudio"), "info");
          return;
        }
        // Start playback when nothing is loaded; otherwise append to Up Next so a paused
        // track keeps its place.
        const snap = get().snap;
        if (!snap?.queue.length || snap.state === "stopped") await api.playTracks(tracks, 0);
        else await api.enqueue(tracks);
      } catch (e) {
        get().notify(i18n.t("notice.importFailed", { error: errText(e) }));
      } finally {
        set({ scanning: false });
      }
    },
    createPlaylist(name, tracks = []) {
      const id = `pl-${crypto.randomUUID()}`;
      void get().editPlaylist({ kind: "create", id, name, entries: tracks.map((track) => ({ id: crypto.randomUUID(), track })) });
      return id;
    },
    renamePlaylist(id, name) {
      void get().editPlaylist({ kind: "rename", id, name });
    },
    deletePlaylist(id) {
      void get().editPlaylist({ kind: "delete", id });
    },
    async addFolder(folder) {
      set({ scanning: true });
      try {
        acceptLibrary(await api.libraryAddFolder(folder));
      } catch (e) {
        get().notify(i18n.t("notice.importFailed", { error: errText(e) }));
      } finally {
        set({ scanning: false });
      }
    },
    async rescan() {
      set({ scanning: true });
      try {
        acceptLibrary(await api.libraryRescan());
      } catch (e) {
        get().notify(i18n.t("notice.importFailed", { error: errText(e) }));
      } finally {
        set({ scanning: false });
      }
    },
    async removeFolder(folder) {
      try {
        acceptLibrary(await api.libraryRemoveFolder(folder));
      } catch (e) {
        get().notify(i18n.t("notice.saveFailed", { error: errText(e) }));
      }
    },
    editPlaylist(edit) {
      // Preserve this window's intent order. Only confirmed snapshots reach the UI.
      playlistWrites = playlistWrites.then(async () => {
        try { acceptPlaylists(await api.playlistsEdit(edit)); }
        catch (e) {
          get().notify(i18n.t("notice.saveFailed", { error: errText(e) }), "error", {
            label: i18n.t("notice.retry"), run: () => { void get().editPlaylist(edit); },
          });
        }
      });
      return playlistWrites;
    },
    removeFromPlaylist(id, index) {
      const entryId = get().playlists.find((p) => p.id === id)?.entryIds[index];
      if (entryId) void get().editPlaylist({ kind: "removeTrack", id, entryId });
    },
    movePlaylistTrack(id, from, to) {
      const p = get().playlists.find((p) => p.id === id);
      if (!p || from === to || from < 0 || from >= p.tracks.length || to < 0 || to >= p.tracks.length) return;
      const entryId = p.entryIds[from];
      const remaining = p.entryIds.filter((e) => e !== entryId);
      void get().editPlaylist({ kind: "moveTrack", id, entryId, beforeEntryId: remaining[to] ?? null });
    },
    addToPlaylist(id, tracks) {
      void get().editPlaylist({ kind: "addTracks", id, entries: tracks.map((track) => ({ id: crypto.randomUUID(), track })) });
    },
    updateDsp(patch) {
      if (!get().dsp) return;
      const id = ++dspEditId;
      set((s) => reconcileDsp({ ...s, dspPending: [...s.dspPending, { id, patch }] }));
      dspWrites = dspWrites.then(async () => {
        try {
          const ack = await api.dspPatch(patch);
          set((s) => reconcileDsp(s, ack, id));
        } catch (e) {
          set((s) => reconcileDsp(s, undefined, id));
          get().notify(i18n.t("notice.saveFailed", { error: errText(e) }));
        }
      });
    },
  };
});

/** The queue item the listener is hearing right now (falls back to the decoding one). */
export function useNowPlaying(): QueueItem | null {
  return usePlayer((s) => s.nowPlaying);
}
