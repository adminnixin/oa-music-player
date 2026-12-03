import type { DspAck, DspSettings, Playlist, Track } from "./types";

export interface PendingDsp { id: number; patch: Partial<DspSettings> }
export interface DspState {
  dsp: DspSettings | null;
  dspConfirmed: DspAck | null;
  dspPending: PendingDsp[];
}

/** Out-of-order events/acknowledgements cannot undo newer confirmed settings. */
export function reconcileDsp(state: DspState, ack?: DspAck, completed?: number): DspState {
  const confirmed = ack && (!state.dspConfirmed || ack.dspRevision >= state.dspConfirmed.dspRevision)
    ? ack : state.dspConfirmed;
  const pending = state.dspPending.filter((p) => p.id !== completed);
  return {
    dspConfirmed: confirmed,
    dspPending: pending,
    dsp: confirmed ? pending.reduce((s, p) => ({ ...s, ...p.patch }), confirmed.dsp) : null,
  };
}

export interface TrackRow { key: string; track: Track; index: number }
export function trackRows(tracks: Track[], playlist?: Playlist): TrackRow[] {
  return tracks.map((track, index) => ({ track, index, key: playlist?.entryIds[index] ?? track.id }));
}
