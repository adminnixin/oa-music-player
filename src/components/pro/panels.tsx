import type { ComponentType } from "react";
import type { PanelId } from "../../store/player";
import { QueueList } from "../QueueList";
import { DspChain } from "./DspChain";
import { Equalizer } from "./Equalizer";
import { LibraryPanel } from "./LibraryPanel";
import { Meters } from "./Meters";
import { OutputPanel } from "./OutputPanel";
import { Spectrum } from "./Spectrum";
import { Vectorscope } from "./Vectorscope";

// Titles are translated at render time via `pro.panel.<id>`.
export const PANELS: Record<PanelId, { Component: ComponentType; span: string }> = {
  spectrum: { Component: Spectrum, span: "col-span-2 row-span-1" },
  meters: { Component: Meters, span: "col-span-1 row-span-1" },
  scope: { Component: Vectorscope, span: "col-span-1 row-span-1" },
  eq: { Component: Equalizer, span: "col-span-2 row-span-1" },
  dsp: { Component: DspChain, span: "col-span-1 row-span-1" },
  output: { Component: OutputPanel, span: "col-span-1 row-span-1" },
  queue: { Component: () => <QueueList dense />, span: "col-span-1 row-span-2" },
  library: { Component: LibraryPanel, span: "col-span-3 row-span-2" },
};
