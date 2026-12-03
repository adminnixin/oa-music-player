import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./i18n";
import App from "./App";
import { DetachedPanel } from "./DetachedPanel";
import type { PanelId } from "./store/player";

import { usePlayer } from "./store/player";
import i18n from "./i18n";
import { errorText } from "./lib/errors";

// Last-resort net for IPC calls nobody awaited: show the failure instead of losing it.
window.addEventListener("unhandledrejection", (e) => {
  const msg = errorText(e.reason);
  usePlayer.getState().notify(i18n.t("notice.unexpected", { error: msg }));
});

const panel = new URLSearchParams(location.search).get("panel") as PanelId | null;

createRoot(document.getElementById("root")!).render(
  <StrictMode>{panel ? <DetachedPanel id={panel} /> : <App />}</StrictMode>,
);
