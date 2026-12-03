// Mirrors the serde types in src-tauri (camelCase).

export interface Track {
  id: string;
  path: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  trackNo: number | null;
  discNo: number | null;
  year: number | null;
  genre: string | null;
  duration: number;
  sampleRate: number;
  bitDepth: number | null;
  channels: number;
  format: string;
  bitrate: number | null;
  start: number;
  end: number | null;
  cue: string | null;
  hasCover: boolean;
}

export interface QueueItem {
  qid: number;
  track: Track;
}

export type Repeat = "off" | "all" | "one";
export type PlayState = "stopped" | "playing" | "paused";

export type FilterKind = "peak" | "lowShelf" | "highShelf" | "lowPass" | "highPass" | "notch" | "bandPass";
export type StageKind = "eq" | "crossfeed" | "width" | "limiter";

export interface EqBand {
  kind: FilterKind;
  freq: number;
  gain: number;
  q: number;
  enabled: boolean;
}

export interface DspSettings {
  order: StageKind[];
  eqEnabled: boolean;
  preampDb: number;
  bands: EqBand[];
  crossfeedEnabled: boolean;
  crossfeedLevelDb: number;
  crossfeedCutoff: number;
  widthEnabled: boolean;
  width: number;
  limiterEnabled: boolean;
  limiterThresholdDb: number;
  limiterReleaseMs: number;
}

export interface OutputConfig {
  device: string | null;
  exclusive: boolean;
  rateLock: boolean;
}

export interface OutputInfo {
  device: string;
  sampleRate: number;
  channels: number;
  exclusive: boolean;
  format: string;
}

export interface DeviceInfo {
  name: string;
  isDefault: boolean;
}

export interface PlayerSnapshot {
  state: PlayState;
  queue: QueueItem[];
  queueRevision: number;
  currentQid: number | null;
  shuffle: boolean;
  repeat: Repeat;
  volume: number;
  speed: number;
  crossfade: number;
  crossfadeSkipSameAlbum: boolean;
  output: OutputInfo | null;
  outputConfig: OutputConfig;
  sourceRate: number | null;
  resampling: boolean;
  bitPerfect: boolean;
  dsp: DspSettings;
  dspRevision: number;
  error: BackendError | null;
  revision: number;
}

export interface AnalysisFrame {
  qid: number | null;
  position: number;
  duration: number;
  spectrum: number[];
  scope: number[];
  correlation: number;
  peak: [number, number];
  rms: [number, number];
  lufsM: number;
  lufsS: number;
  lufsI: number;
  sampleRate: number;
  underruns: number;
}

export interface LibraryData {
  revision: number;
  folders: string[];
  tracks: Track[];
}

export interface Playlist {
  id: string;
  name: string;
  tracks: Track[];
  entryIds: string[];
}

export interface PlaylistSnapshot { revision: number; playlists: Playlist[] }
export interface PlaylistEntry { id: string; track: Track }
export type PlaylistEdit =
  | { kind: "create"; id: string; name: string; entries: PlaylistEntry[] }
  | { kind: "rename"; id: string; name: string }
  | { kind: "delete"; id: string }
  | { kind: "addTracks"; id: string; entries: PlaylistEntry[] }
  | { kind: "removeTrack"; id: string; entryId: string }
  | { kind: "moveTrack"; id: string; entryId: string; beforeEntryId: string | null };
export interface DspAck { dsp: DspSettings; dspRevision: number }
export interface BackendError { code: string; detail: string }

export interface LyricWord {
  time: number;
  text: string;
}
export interface LyricLine {
  time: number;
  text: string;
  words: LyricWord[];
}
export interface Lyrics {
  synced: boolean;
  source: string;
  lines: LyricLine[];
}
