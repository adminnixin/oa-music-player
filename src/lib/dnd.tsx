import { AnimatePresence, motion, useMotionValue, useSpring } from "motion/react";
import { useEffect, useId, useRef } from "react";
import { create } from "zustand";
import { ListMusic, LayoutGrid } from "lucide-react";
import type { Track } from "./types";
import type { PanelId } from "../store/player";

/**
 * Pointer-based drag and drop for in-app drags (tracks → queue/playlists, panel swapping).
 *
 * HTML5 drag-and-drop can't be used: on Windows, Tauri disables it inside the webview
 * whenever OS file drops (`dragDropEnabled`) are on, and we need those. This uses plain
 * pointer events instead, which work everywhere:
 *   - sources call `useDragSource` and spread `onPointerDown`; a drag starts after 6 px
 *   - targets call `useDropTarget` and spread `targetProps` (a data attribute for hit-testing)
 *   - `<DragGhost/>` follows the cursor with a spring
 */
export type DragPayload = { kind: "tracks"; tracks: Track[] } | { kind: "panel"; id: PanelId };

interface Target {
  accepts: (p: DragPayload) => boolean;
  onDrop: (p: DragPayload) => void;
}

interface DnDState {
  payload: DragPayload | null;
  label: string;
  overId: string | null;
  x: number;
  y: number;
}

export const useDnD = create<DnDState>(() => ({ payload: null, label: "", overId: null, x: 0, y: 0 }));
const targets = new Map<string, Target>();

function targetAt(x: number, y: number, payload: DragPayload): string | null {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-id]");
  const id = el?.dataset.dropId ?? null;
  return id && targets.get(id)?.accepts(payload) ? id : null;
}

/** A drag that just ended must not also count as a click on the source. */
function swallowNextClick() {
  const stop = (e: Event) => {
    e.stopPropagation();
    e.preventDefault();
  };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
}

export function useDragSource(make: () => { payload: DragPayload; label: string } | null) {
  const makeRef = useRef(make);
  makeRef.current = make;

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const sx = e.clientX;
    const sy = e.clientY;
    let started = false;

    const move = (ev: PointerEvent) => {
      if (!started) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
        const made = makeRef.current();
        if (!made) return cleanup();
        started = true;
        document.body.style.cursor = "grabbing";
        useDnD.setState({ payload: made.payload, label: made.label });
      }
      const payload = useDnD.getState().payload!;
      useDnD.setState({ x: ev.clientX, y: ev.clientY, overId: targetAt(ev.clientX, ev.clientY, payload) });
    };
    const up = (ev: PointerEvent) => {
      if (started) {
        const { payload } = useDnD.getState();
        const id = payload && targetAt(ev.clientX, ev.clientY, payload);
        if (payload && id) targets.get(id)?.onDrop(payload);
        swallowNextClick();
      }
      cleanup();
    };
    const key = (ev: KeyboardEvent) => ev.key === "Escape" && cleanup();
    function cleanup() {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("keydown", key);
      document.body.style.cursor = "";
      if (started) useDnD.setState({ payload: null, overId: null });
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("keydown", key);
  };

  return { onPointerDown };
}

export function useDropTarget(
  accepts: (p: DragPayload) => boolean,
  onDrop: (p: DragPayload) => void,
  id?: string,
) {
  const auto = useId();
  const dropId = id ?? auto;
  const handlers = useRef<Target>({ accepts, onDrop });
  handlers.current = { accepts, onDrop };
  useEffect(() => {
    targets.set(dropId, { accepts: (p) => handlers.current.accepts(p), onDrop: (p) => handlers.current.onDrop(p) });
    return () => {
      targets.delete(dropId);
    };
  }, [dropId]);
  const over = useDnD((s) => s.overId === dropId);
  const active = useDnD((s) => (s.payload ? accepts(s.payload) : false));
  return { targetProps: { "data-drop-id": dropId }, over, active };
}

export const isTracks = (p: DragPayload): p is Extract<DragPayload, { kind: "tracks" }> => p.kind === "tracks";

/** The floating chip that follows the cursor during a drag. */
export function DragGhost() {
  const payload = useDnD((s) => s.payload);
  const label = useDnD((s) => s.label);
  const hasTarget = useDnD((s) => s.overId !== null);
  const mx = useMotionValue(0);
  const my = useMotionValue(0);
  const x = useSpring(mx, { stiffness: 900, damping: 50, mass: 0.4 });
  const y = useSpring(my, { stiffness: 900, damping: 50, mass: 0.4 });

  useEffect(
    () =>
      useDnD.subscribe((s) => {
        if (!s.payload) return;
        // First frame of a drag: jump, don't fly in from the corner.
        if (mx.get() === 0 && my.get() === 0) {
          x.jump(s.x + 14);
          y.jump(s.y + 14);
        }
        mx.set(s.x + 14);
        my.set(s.y + 14);
      }),
    [],
  );
  useEffect(() => {
    if (!payload) {
      mx.set(0);
      my.set(0);
    }
  }, [payload]);

  const count = payload?.kind === "tracks" ? payload.tracks.length : 0;
  return (
    <AnimatePresence>
      {payload && (
        <motion.div
          style={{ x, y }}
          initial={{ opacity: 0, scale: 0.7 }}
          animate={{ opacity: 1, scale: hasTarget ? 1.06 : 1 }}
          exit={{ opacity: 0, scale: 0.7 }}
          transition={{ type: "spring", stiffness: 500, damping: 30 }}
          className="glass-strong pointer-events-none fixed left-0 top-0 z-[200] flex max-w-[260px] items-center gap-2 rounded-xl px-3 py-2 text-[12px] font-medium"
        >
          {payload.kind === "tracks" ? <ListMusic size={14} className="shrink-0 text-white/70" /> : <LayoutGrid size={14} className="shrink-0 text-white/70" />}
          <span className="truncate">{label}</span>
          {count > 1 && (
            <span className="grid h-5 min-w-5 place-items-center rounded-full bg-[var(--color-accent)] px-1.5 text-[10px] font-bold">{count}</span>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Render-prop wrappers so list rows can participate without being split into components. */
export function Droppable({
  accepts,
  onDrop,
  children,
}: {
  accepts: (p: DragPayload) => boolean;
  onDrop: (p: DragPayload) => void;
  children: (s: ReturnType<typeof useDropTarget>) => React.ReactNode;
}) {
  return <>{children(useDropTarget(accepts, onDrop))}</>;
}

export function Draggable({
  make,
  children,
}: {
  make: () => { payload: DragPayload; label: string } | null;
  children: (onPointerDown: (e: React.PointerEvent) => void) => React.ReactNode;
}) {
  return <>{children(useDragSource(make).onPointerDown)}</>;
}

/** Payload for dragging tracks, labelled with the first title. */
export const dragTracks = (tracks: Track[]) =>
  tracks.length ? { payload: { kind: "tracks" as const, tracks }, label: tracks[0].title } : null;
