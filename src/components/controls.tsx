import { motion } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { bus, livePosition, useAnimationFrame } from "../lib/analysis";
import { fmtTime } from "../lib/format";
import { itemVariants, springs, tap } from "../lib/springs";
import { useSlider } from "../lib/useSlider";
import { usePlayer } from "../store/player";

export function IconButton({
  children,
  onClick,
  active,
  size = 36,
  title,
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
  size?: number;
  title?: string;
  className?: string;
}) {
  return (
    <motion.button
      title={title}
      onClick={onClick}
      whileHover={{ scale: 1.08, backgroundColor: "rgba(255,255,255,0.1)" }}
      whileTap={tap}
      transition={springs.press}
      style={{ width: size, height: size, borderRadius: size / 2.6 }}
      className={`grid shrink-0 place-items-center transition-colors ${
        active ? "text-[var(--color-accent-2)]" : "text-white/85 hover:text-white"
      } ${className}`}
    >
      {children}
    </motion.button>
  );
}

export function Transport({ size = "lg" }: { size?: "lg" | "sm" }) {
  const { t } = useTranslation();
  const state = usePlayer((s) => s.snap?.state ?? "stopped");
  const shuffle = usePlayer((s) => s.snap?.shuffle ?? false);
  const repeat = usePlayer((s) => s.snap?.repeat ?? "off");
  const big = size === "lg";
  const playing = state === "playing";
  const nextRepeat = repeat === "off" ? "all" : repeat === "all" ? "one" : "off";

  return (
    <motion.div variants={itemVariants} className="flex items-center justify-center gap-2">
      <IconButton title={t("common.shuffle")} active={shuffle} onClick={() => api.setShuffle(!shuffle)} size={big ? 38 : 30}>
        <Shuffle size={big ? 18 : 15} />
      </IconButton>
      <IconButton title={t("common.previous")} onClick={() => api.prev()} size={big ? 52 : 34}>
        <SkipBack size={big ? 28 : 18} fill="currentColor" />
      </IconButton>
      <motion.button
        onClick={() => api.toggle()}
        whileHover={{ scale: 1.06 }}
        whileTap={{ scale: 0.82 }}
        transition={springs.press}
        className={`grid place-items-center rounded-full ${big ? "h-16 w-16 bg-white text-black" : "h-10 w-10 bg-white/90 text-black"}`}
        title={playing ? t("common.pause") : t("common.play")}
      >
        <motion.span
          key={playing ? "pause" : "play"}
          initial={{ scale: 0.4, opacity: 0, rotate: -30 }}
          animate={{ scale: 1, opacity: 1, rotate: 0 }}
          transition={springs.press}
          className="grid place-items-center"
        >
          {playing ? (
            <Pause size={big ? 30 : 18} fill="currentColor" />
          ) : (
            <Play size={big ? 30 : 18} fill="currentColor" className="translate-x-[2px]" />
          )}
        </motion.span>
      </motion.button>
      <IconButton title={t("common.next")} onClick={() => api.next()} size={big ? 52 : 34}>
        <SkipForward size={big ? 28 : 18} fill="currentColor" />
      </IconButton>
      <IconButton title={t(`common.repeatMode.${repeat}`)} active={repeat !== "off"} onClick={() => api.setRepeat(nextRepeat)} size={big ? 38 : 30}>
        {repeat === "one" ? <Repeat1 size={big ? 18 : 15} /> : <Repeat size={big ? 18 : 15} />}
      </IconButton>
    </motion.div>
  );
}

/** Fire-and-forget; never let an IPC failure break the pointer or animation loop. */
function sendScrub(pos: number, active: boolean) {
  try {
    api.scrub(pos, active).catch(() => {});
  } catch {
    /* no backend (browser preview) */
  }
}

/**
 * Progress bar. Reads the position every animation frame (no React re-render) and turns
 * drags into engine scrub commands: the engine plays short pitch-preserved grains at the
 * scrub point, so you can hear where you are while dragging.
 *
 * - pointer moves only record the target; at most one scrub is sent per ~33 ms
 * - after release the bar holds the dropped position until the engine reports it (≤1 s),
 *   so it never snaps back to the old position for a frame
 */
export function Scrubber({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  const playing = usePlayer((s) => s.snap?.state === "playing");
  const fill = useRef<HTMLDivElement>(null);
  const knob = useRef<HTMLDivElement>(null);
  const elapsed = useRef<HTMLSpanElement>(null);
  const remain = useRef<HTMLSpanElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pos: number; dur: number } | null>(null);
  const hold = useRef<{ target: number; until: number } | null>(null);
  const pending = useRef<number | null>(null);
  const lastSent = useRef(0);
  const [hover, setHover] = useState(false);
  const [dragging, setDragging] = useState(false);
  const hot = hover || dragging;

  useAnimationFrame((f) => {
    const now = performance.now();
    if (pending.current !== null && now - lastSent.current > 33) {
      sendScrub(pending.current, true);
      lastSent.current = now;
      pending.current = null;
    }
    let pos: number;
    if (drag.current) {
      pos = drag.current.pos;
    } else if (hold.current) {
      const live = livePosition(playing);
      if (Math.abs(live - hold.current.target) < 1.5 || now > hold.current.until) {
        hold.current = null;
        pos = live;
      } else {
        pos = hold.current.target;
      }
    } else {
      pos = livePosition(playing);
    }
    const dur = drag.current?.dur ?? f.duration ?? 0;
    const p = dur > 0 ? Math.min(1, Math.max(0, pos / dur)) : 0;
    if (fill.current) fill.current.style.transform = `scaleX(${p})`;
    if (knob.current) knob.current.style.left = `${p * 100}%`;
    if (bar.current) {
      bar.current.setAttribute("aria-valuenow", String(Math.round(pos)));
      bar.current.setAttribute("aria-valuemax", String(Math.round(dur)));
      bar.current.setAttribute("aria-valuetext", `${fmtTime(pos)} / ${fmtTime(dur)}`);
    }
    if (elapsed.current) elapsed.current.textContent = fmtTime(pos);
    if (remain.current) remain.current.textContent = `-${fmtTime(Math.max(0, dur - pos))}`;
  });

  const posAt = (clientX: number, dur: number) => {
    const r = bar.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * dur;
  };
  const end = () => {
    if (!drag.current) return;
    const target = drag.current.pos;
    drag.current = null;
    pending.current = null;
    hold.current = { target, until: performance.now() + 1000 };
    sendScrub(target, false);
    setDragging(false);
  };

  return (
    <div className="w-full">
      <div
        ref={bar}
        role="slider"
        aria-label={t("common.seek")}
        aria-valuemin={0}
        tabIndex={0}
        className="relative flex h-5 cursor-pointer touch-none items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-white/50"
        onKeyDown={(e) => {
          const dur = bus.latest.duration;
          if (!dur) return;
          const pos = livePosition(playing);
          const step = e.shiftKey ? 30 : 5;
          const to =
            e.key === "ArrowRight" || e.key === "ArrowUp" ? pos + step
            : e.key === "ArrowLeft" || e.key === "ArrowDown" ? pos - step
            : e.key === "Home" ? 0
            : e.key === "End" ? dur - 1
            : null;
          if (to === null) return;
          e.preventDefault();
          e.stopPropagation(); // the window-level shortcuts would seek a second time
          const target = Math.min(dur, Math.max(0, to));
          hold.current = { target, until: performance.now() + 1000 };
          api.seek(target);
        }}
        onPointerEnter={() => setHover(true)}
        onPointerLeave={() => setHover(false)}
        onPointerDown={(e) => {
          const dur = bus.latest.duration;
          if (!dur || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { pos: posAt(e.clientX, dur), dur };
          pending.current = drag.current.pos;
          setDragging(true);
        }}
        onPointerMove={(e) => {
          if (!drag.current) return;
          drag.current.pos = posAt(e.clientX, drag.current.dur);
          pending.current = drag.current.pos;
        }}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
      >
        <motion.div
          animate={{ height: hot ? 9 : 5 }}
          transition={springs.press}
          className="relative w-full overflow-hidden rounded-full bg-white/20"
        >
          <div ref={fill} className="absolute inset-0 origin-left bg-white/85" style={{ transform: "scaleX(0)" }} />
        </motion.div>
        <motion.div
          ref={knob}
          animate={{ scale: dragging ? 1.25 : hot ? 1 : 0 }}
          transition={springs.press}
          className="pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
        />
      </div>
      {!compact && (
        <div className="tabular mt-1 flex justify-between text-[11px] font-medium text-white/55">
          <span ref={elapsed}>0:00</span>
          <span ref={remain}>-0:00</span>
        </div>
      )}
    </div>
  );
}


/** Last non-zero volume, so unmute returns to where you were (shared by all sliders). */
let lastAudibleVolume = 0.8;

export function VolumeSlider({ width = 140 }: { width?: number }) {
  const { t } = useTranslation();
  const vol = usePlayer((s) => s.snap?.volume ?? 0.8);
  useEffect(() => {
    if (vol > 0) lastAudibleVolume = vol;
  }, [vol]);
  const last = useRef(0);
  const send = (x: number) => {
    const now = performance.now();
    if (now - last.current > 30) {
      last.current = now;
      api.setVolume(x);
    }
  };
  const slider = useSlider(vol, (x) => api.setVolume(x), send);
  const v = slider.value;
  const Icon = v === 0 ? VolumeX : v < 0.5 ? Volume1 : Volume2;
  return (
    <div className="flex items-center gap-2 text-white/70">
      <IconButton size={28} onClick={() => api.setVolume(v > 0 ? 0 : lastAudibleVolume)} title={v > 0 ? t("common.mute") : t("common.unmute")}>
        <Icon size={16} />
      </IconButton>
      <input
        type="range"
        className="slider"
        min={0}
        max={1}
        step={0.005}
        aria-label={t("output.volume")}
        {...slider.props}
        style={{ width, ["--fill" as string]: `${v * 100}%` }}
      />
    </div>
  );
}
