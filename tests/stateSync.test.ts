import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileDsp, trackRows, type DspState } from "../src/lib/stateSync.ts";
import { backendErrors } from "../src/i18n/backendErrors.ts";
import type { DspSettings, Playlist, Track } from "../src/lib/types.ts";

const dsp: DspSettings = { order: [], eqEnabled: false, preampDb: 0, bands: [], crossfeedEnabled: false,
  crossfeedLevelDb: -6, crossfeedCutoff: 700, widthEnabled: false, width: 1, limiterEnabled: false,
  limiterThresholdDb: -0.3, limiterReleaseMs: 80 };
const state = (): DspState => ({ dsp, dspConfirmed: { dsp, dspRevision: 0 }, dspPending: [] });

test("EQ and DSP panels share optimistic patches without overwriting one another", () => {
  const s = reconcileDsp({ ...state(), dspPending: [
    { id: 1, patch: { crossfeedEnabled: true } }, { id: 2, patch: { preampDb: -3 } },
  ] });
  assert.equal(s.dsp!.crossfeedEnabled, true); assert.equal(s.dsp!.preampDb, -3);
  const ack = reconcileDsp(s, { dsp: { ...dsp, crossfeedEnabled: true }, dspRevision: 1 }, 1);
  assert.equal(ack.dsp!.crossfeedEnabled, true); assert.equal(ack.dsp!.preampDb, -3);
  assert.deepEqual(ack.dspPending.map((p) => p.id), [2]);
});

test("late acknowledgements and old events cannot roll back another window", () => {
  const s = reconcileDsp(state(), { dsp: { ...dsp, width: 0.4 }, dspRevision: 3 });
  assert.equal(reconcileDsp(s, { dsp, dspRevision: 2 }).dsp!.width, 0.4);
});

test("a failed patch removes only its own optimistic values", () => {
  const s = reconcileDsp({ ...state(), dspPending: [
    { id: 1, patch: { crossfeedEnabled: true } }, { id: 2, patch: { preampDb: -2 } },
  ] });
  const failed = reconcileDsp(s, undefined, 1);
  assert.equal(failed.dsp!.crossfeedEnabled, false); assert.equal(failed.dsp!.preampDb, -2);
});

test("duplicate playlist tracks retain independent keys through filtering and moves", () => {
  const track = { id: "same", title: "same" } as Track;
  const p: Playlist = { id: "p", name: "p", tracks: [track, track], entryIds: ["first", "second"] };
  const rows = trackRows(p.tracks, p);
  assert.deepEqual(rows.map((r) => r.key), ["first", "second"]);
  const selected = new Set(["second"]);
  assert.equal(rows.filter((r) => selected.has(r.key)).length, 1);
  assert.equal(rows.filter((r) => r.key === "second")[0].index, 1);
  assert.deepEqual(trackRows(p.tracks, { ...p, entryIds: ["second", "first"] }).map((r) => r.key), ["second", "first"]);
});

test("all six languages provide every backend error message", () => {
  for (const [language, messages] of Object.entries(backendErrors)) {
    assert.deepEqual(Object.keys(messages).sort(), Object.keys(backendErrors.en).sort(), language);
    assert.ok(Object.values(messages).every((s) => s.length > 0), language);
  }
});
