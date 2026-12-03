import { useEffect, useRef } from "react";

/** Keeps a canvas' backing store matched to its CSS size x devicePixelRatio. */
export function useCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const size = useRef({ w: 1, h: 1, dpr: 1 });
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, cv.clientWidth);
      const h = Math.max(1, cv.clientHeight);
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      size.current = { w, h, dpr };
    });
    ro.observe(cv);
    return () => ro.disconnect();
  }, []);
  const ctx = () => {
    const c = ref.current?.getContext("2d");
    if (!c) return null;
    const { dpr } = size.current;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    return c;
  };
  return { ref, size, ctx };
}
