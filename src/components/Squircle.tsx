import { forwardRef, useEffect, useImperativeHandle, useRef, type CSSProperties } from "react";
import { motion, type HTMLMotionProps } from "motion/react";

const nativeSquircle = typeof CSS !== "undefined" && CSS.supports?.("corner-shape", "squircle");

/**
 * Superellipse corner path (Figma-style "corner smoothing" 0.6) for engines without
 * `corner-shape`. Each corner is a cubic pair whose handles extend the straight edge,
 * giving continuous curvature instead of a circular arc's abrupt change.
 */
export function squirclePath(w: number, h: number, r: number, smoothing = 0.6) {
  r = Math.min(r, w / 2, h / 2);
  const p = Math.min(r * (1 + smoothing), w / 2, h / 2); // extent of the smoothed corner
  const a = r * 0.29289; // arc-to-handle ratio
  const c = (p - r) * 0.5 + a;
  return [
    `M ${p} 0`,
    `L ${w - p} 0`,
    `C ${w - p + c} 0 ${w} ${p - c} ${w} ${p}`,
    `L ${w} ${h - p}`,
    `C ${w} ${h - p + c} ${w - p + c} ${h} ${w - p} ${h}`,
    `L ${p} ${h}`,
    `C ${p - c} ${h} 0 ${h - p + c} 0 ${h - p}`,
    `L 0 ${p}`,
    `C 0 ${p - c} ${p - c} 0 ${p} 0`,
    "Z",
  ].join(" ");
}

type Props = HTMLMotionProps<"div"> & { radius?: number };

/** A div with continuous (squircle) corners. Motion-enabled for layout animations. */
export const Squircle = forwardRef<HTMLDivElement, Props>(function Squircle(
  { radius = 22, className = "", style, ...rest },
  outer,
) {
  const ref = useRef<HTMLDivElement>(null);
  useImperativeHandle(outer, () => ref.current!);

  useEffect(() => {
    if (nativeSquircle || !ref.current) return;
    const el = ref.current;
    const ro = new ResizeObserver(([e]) => {
      const box = e.borderBoxSize?.[0];
      const width = box?.inlineSize ?? el.offsetWidth;
      const height = box?.blockSize ?? el.offsetHeight;
      el.style.clipPath = `path('${squirclePath(width, height, radius * 1.25)}')`;
    });
    ro.observe(el, { box: "border-box" });
    return () => ro.disconnect();
  }, [radius]);

  // Radius is set inline (not only via the .squircle class) so Motion can counter-scale it
  // during layout morphs; otherwise corners visibly warp while the box resizes.
  const s: CSSProperties = {
    ["--sq-r" as string]: `${radius}px`,
    borderRadius: nativeSquircle ? radius * 1.6 : radius,
    ...(style as CSSProperties),
  };
  return <motion.div ref={ref} className={`squircle ${className}`} style={s as never} {...rest} />;
});
