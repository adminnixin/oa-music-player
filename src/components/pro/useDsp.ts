import type { DspSettings } from "../../lib/types";
import { usePlayer } from "../../store/player";

/** Shared optimistic state; the engine applies only the fields changed by a panel. */
export function useDsp(): [DspSettings | null, (patch: Partial<DspSettings>) => void] {
  return [usePlayer((s) => s.dsp), usePlayer((s) => s.updateDsp)];
}
