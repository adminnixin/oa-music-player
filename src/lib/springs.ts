import type { Transition } from "motion/react";

// Apple-style spring presets (stiffness / damping / mass). All animations run on
// transform/opacity so they stay on the compositor and hold 120 Hz.
export const springs = {
  /** Layout morph between Minimal and Pro. Critically damped-ish, no overshoot wobble. */
  morph: { type: "spring", stiffness: 260, damping: 32, mass: 1 } satisfies Transition,
  /** Buttons and toggles: quick with a small, physical overshoot. */
  press: { type: "spring", stiffness: 520, damping: 22, mass: 0.6 } satisfies Transition,
  /** Sheets, popovers, panels. */
  sheet: { type: "spring", stiffness: 340, damping: 30, mass: 0.9 } satisfies Transition,
  /** Lyrics line scroll: soft and floaty like Apple Music. */
  lyric: { type: "spring", stiffness: 120, damping: 22, mass: 1 } satisfies Transition,
  /** Artwork breathing when play state changes. */
  artwork: { type: "spring", stiffness: 200, damping: 20, mass: 1 } satisfies Transition,
} as const;

/**
 * Mode switch choreography. Only the artwork is a shared element (it morphs between
 * layouts); everything else cross-dissolves. The outgoing view fades quickly, and the
 * incoming view's pieces rise in on one spring with an even stagger, so all text moves
 * at the same speed.
 */
export const viewVariants = {
  enter: {},
  show: { transition: { staggerChildren: 0.035, delayChildren: 0.06 } },
  exit: { opacity: 0, transition: { duration: 0.18, ease: [0.4, 0, 1, 1] } },
} as const;

export const itemVariants = {
  enter: { opacity: 0, y: 14, scale: 0.985 },
  show: { opacity: 1, y: 0, scale: 1, transition: springs.morph },
} as const;

export const tap = { scale: 0.86 };
export const hover = { scale: 1.06 };
