import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import type {
  AnalysisFrame,
  DeviceInfo,
  DspSettings,
  DspAck,
  LibraryData,
  Lyrics,
  OutputConfig,
  PlayerSnapshot,
  PlaylistEdit,
  PlaylistSnapshot,
  Repeat,
  Track,
} from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Cover art URL served by the Rust `art://` protocol (cached by the webview). */
export const artUrl = (path: string) => convertFileSrc(path, "art");

export const api = {
  libraryGet: () => invoke<LibraryData>("library_get"),
  libraryAddFolder: (folder: string) => invoke<LibraryData>("library_add_folder", { folder }),
  libraryRemoveFolder: (folder: string) => invoke<LibraryData>("library_remove_folder", { folder }),
  libraryRescan: () => invoke<LibraryData>("library_rescan"),
  scanPaths: (paths: string[]) => invoke<Track[]>("scan_paths", { paths }),
  playlistsGet: () => invoke<PlaylistSnapshot>("playlists_get"),
  playlistsEdit: (edit: PlaylistEdit) => invoke<PlaylistSnapshot>("playlists_edit", { edit }),
  lyrics: (track: Track) => invoke<Lyrics | null>("get_lyrics", { track }),

  state: () => invoke<PlayerSnapshot | null>("player_state"),
  playTracks: (tracks: Track[], start = 0) => invoke("player_play_tracks", { tracks, start }),
  enqueue: (tracks: Track[], next = false) => invoke("player_enqueue", { tracks, next }),
  playQid: (qid: number) => invoke("player_play_qid", { qid }),
  play: () => invoke("player_play"),
  pause: () => invoke("player_pause"),
  toggle: () => invoke("player_toggle"),
  stop: () => invoke("player_stop"),
  next: () => invoke("player_next"),
  prev: () => invoke("player_prev"),
  seek: (pos: number) => invoke("player_seek", { pos }),
  scrub: (pos: number, active: boolean) => invoke("player_scrub", { pos, active }),
  setVolume: (volume: number) => invoke("player_set_volume", { volume }),
  setSpeed: (speed: number) => invoke("player_set_speed", { speed }),
  setShuffle: (shuffle: boolean) => invoke("player_set_shuffle", { shuffle }),
  setRepeat: (repeat: Repeat) => invoke("player_set_repeat", { repeat }),
  setCrossfade: (secs: number, skipSameAlbum: boolean) =>
    invoke("player_set_crossfade", { secs, skipSameAlbum }),
  queueRemove: (qid: number) => invoke("queue_remove", { qid }),
  queueMove: (from: number, to: number) => invoke("queue_move", { from, to }),
  queueClear: () => invoke("queue_clear"),
  dspPatch: (patch: Partial<DspSettings>) => invoke<DspAck>("dsp_patch", { patch }),
  outputDevices: () => invoke<DeviceInfo[]>("output_devices"),
  outputSet: (config: OutputConfig) => invoke("output_set", { config }),
  windowEffect: (effect: string) => invoke("window_effect", { effect }),
  openPanel: (panel: string) => invoke("open_panel", { panel }),

  subscribeAnalysis(onFrame: (f: AnalysisFrame) => void) {
    const ch = new Channel<AnalysisFrame>();
    ch.onmessage = onFrame;
    return invoke("subscribe_analysis", { channel: ch });
  },
};
