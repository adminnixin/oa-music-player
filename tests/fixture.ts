// Real app/store/components with only the native IPC boundary replaced for browser QA.
import { mockIPC, mockWindows, mockConvertFileSrc } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

declare global {
  interface Window {
    qaInvoke: (command: string, payload: unknown) => Promise<unknown>;
    qa: Record<string, any>;
  }
}
mockWindows(new URLSearchParams(location.search).get("panel") ? "panel-test" : "main");
mockConvertFileSrc("windows");
mockIPC((cmd, args) => window.qaInvoke(cmd, args), { shouldMockEvents: true });
const [{ usePlayer }, dialogs, { default: i18n }] = await Promise.all([
  import("../src/store/player"), import("../src/components/Dialog"), import("../src/i18n"),
]);
window.qa = { usePlayer, emit, ...dialogs, i18n };
await import("../src/main");
