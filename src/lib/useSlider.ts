import { useEffect, useRef, useState, type ChangeEvent, type PointerEvent } from "react";

/**
 * Range input that sends its final value to the engine however it was changed.
 *
 * While a pointer drags, the value is shown locally (and optionally streamed via `live`);
 * the release commits it. Keyboard and assistive-tech changes have no pointer, so each
 * change commits at once. The local value is dropped shortly after a commit, once the
 * engine's snapshot has caught up, so the input never sticks on a stale value.
 */
export function useSlider(value: number, commit: (v: number) => void, live?: (v: number) => void) {
  const [local, setLocal] = useState<number | null>(null);
  const down = useRef(false);
  const release = useRef(0);
  useEffect(() => () => clearTimeout(release.current), []);

  const finish = (v: number) => {
    commit(v);
    clearTimeout(release.current);
    release.current = window.setTimeout(() => setLocal(null), 250);
  };
  const up = (e: PointerEvent<HTMLInputElement>) => {
    if (!down.current) return;
    down.current = false;
    finish(Number(e.currentTarget.value));
  };

  return {
    value: local ?? value,
    props: {
      value: local ?? value,
      onPointerDown: () => {
        down.current = true;
        clearTimeout(release.current);
      },
      onChange: (e: ChangeEvent<HTMLInputElement>) => {
        const v = Number(e.target.value);
        setLocal(v);
        if (down.current) live?.(v);
        else finish(v);
      },
      onPointerUp: up,
      onPointerCancel: up,
    },
  };
}
