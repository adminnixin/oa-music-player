import { useEffect, useRef } from "react";
import { api, isTauri } from "./api";
import type { AnalysisFrame } from "./types";

/**
 * 60 fps analysis frames bypass React state entirely: they land in a mutable bus and
 * visualizers read the latest frame inside their own requestAnimationFrame loop. Only
 * low-frequency facts (the audible queue item changing) are pushed into the store.
 */
const empty: AnalysisFrame = {
  qid: null,
  position: 0,
  duration: 0,
  spectrum: [],
  scope: [],
  correlation: 0,
  peak: [-120, -120],
  rms: [-120, -120],
  lufsM: -99,
  lufsS: -99,
  lufsI: -99,
  sampleRate: 0,
  underruns: 0,
};

export const bus = {
  latest: empty,
  receivedAt: 0,
  qidListeners: new Set<(qid: number | null) => void>(),
};

let started = false;
export async function startAnalysis() {
  if (started || !isTauri) return;
  started = true;
  let lastQid: number | null = null;
  await api.subscribeAnalysis((f) => {
    bus.latest = f;
    bus.receivedAt = performance.now();
    if (f.qid !== lastQid) {
      lastQid = f.qid;
      bus.qidListeners.forEach((l) => l(f.qid));
    }
  }).catch((e) => {
    started = false; // allow init() to retry
    throw e;
  });
}

/** Run `draw` every animation frame with the latest analysis frame. */
export function useAnimationFrame(draw: (f: AnalysisFrame, dt: number) => void) {
  const ref = useRef(draw);
  ref.current = draw;
  useEffect(() => {
    let id = 0;
    let last = performance.now();
    const loop = (t: number) => {
      // Schedule first: one bad frame must not kill the visual for the rest of the session.
      id = requestAnimationFrame(loop);
      const dt = Math.min(0.1, (t - last) / 1000);
      last = t;
      ref.current(bus.latest, dt);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, []);
}

/** Interpolated playback position: frames arrive at 60 Hz, displays may run at 120 Hz. */
export function livePosition(playing: boolean) {
  const f = bus.latest;
  if (!playing || !bus.receivedAt) return f.position;
  const ahead = Math.min(0.05, (performance.now() - bus.receivedAt) / 1000);
  return Math.min(f.duration || Infinity, f.position + ahead);
}
