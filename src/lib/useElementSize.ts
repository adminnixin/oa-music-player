import { useEffect, useState } from "react";

/** Observe layout changes even when React has no reason to render. */
export function useElementSize(initial = { w: 0, h: 0 }) {
  const [element, ref] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState(initial);
  useEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const { width: w, height: h } = entry.contentRect;
      if (w > 0 && h > 0) setSize((s) => s.w === w && s.h === h ? s : { w, h });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [ref, size] as const;
}
