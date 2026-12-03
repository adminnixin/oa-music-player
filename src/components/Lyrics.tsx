import { motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api, isTauri } from "../lib/api";
import { bus, livePosition, useAnimationFrame } from "../lib/analysis";
import { springs } from "../lib/springs";
import type { Lyrics as LyricsData, Track } from "../lib/types";
import { usePlayer } from "../store/player";

/**
 * Kinetic synced lyrics, Apple Music style: the active line is large and crisp, lines
 * further away shrink, dim and blur; the column glides with a soft spring. Enhanced LRC
 * word timing fills each word as it is sung. Clicking a line seeks to it.
 */
export function Lyrics({ track }: { track: Track | null }) {
  const { t } = useTranslation();
  const [data, setData] = useState<LyricsData | null>(null);
  const [active, setActive] = useState(-1);
  const playing = usePlayer((s) => s.snap?.state === "playing");
  const container = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<(HTMLDivElement | null)[]>([]);
  const wordRefs = useRef<Map<string, HTMLSpanElement>>(new Map());
  const [offset, setOffset] = useState(0);
  const [userScrolling, setUserScrolling] = useState(false);
  const scrollTimer = useRef<number>(0);

  useEffect(() => {
    setData(null);
    setActive(-1);
    if (!track || !isTauri) return;
    let alive = true;
    api.lyrics(track).then((l) => alive && setData(l));
    return () => {
      alive = false;
    };
  }, [track?.id]);

  useAnimationFrame(() => {
    if (!data?.synced || bus.latest.qid === null) return;
    const pos = livePosition(playing) + 0.15; // lead slightly, like Apple Music
    let idx = -1;
    for (let i = 0; i < data.lines.length; i++) {
      if (data.lines[i].time <= pos) idx = i;
      else break;
    }
    if (idx !== active) setActive(idx);
    // Per-word fill for enhanced LRC
    const line = data.lines[idx];
    if (line?.words.length) {
      line.words.forEach((w, wi) => {
        const el = wordRefs.current.get(`${idx}:${wi}`);
        if (!el) return;
        const end = line.words[wi + 1]?.time ?? data.lines[idx + 1]?.time ?? w.time + 1;
        const p = Math.min(1, Math.max(0, (pos - w.time) / Math.max(0.05, end - w.time)));
        el.style.backgroundSize = `${p * 100}% 100%`;
      });
    }
  });

  // Centre the active line at ~35% of the viewport.
  useEffect(() => {
    const el = lineRefs.current[Math.max(0, active)];
    const box = container.current;
    if (!el || !box || userScrolling) return;
    setOffset(box.clientHeight * 0.35 - el.offsetTop - el.offsetHeight / 2);
  }, [active, data, userScrolling]);

  if (!track) return null;
  if (!data) {
    return (
      <div className="grid h-full place-items-center text-lg font-semibold text-white/35">
        {isTauri ? t("player.noLyrics") : ""}
      </div>
    );
  }

  if (!data.synced) {
    return (
      <div className="scroll-thin mask-fade-y h-full overflow-y-auto px-2 py-[30%]">
        {data.lines.map((l, i) => (
          <p key={i} className="mb-3 text-2xl font-bold leading-snug text-white/80">
            {l.text || " "}
          </p>
        ))}
      </div>
    );
  }

  return (
    <div
      ref={container}
      className="mask-fade-y relative h-full overflow-hidden"
      onWheel={(e) => {
        setUserScrolling(true);
        setOffset((o) => o - e.deltaY);
        clearTimeout(scrollTimer.current);
        scrollTimer.current = window.setTimeout(() => setUserScrolling(false), 2500);
      }}
    >
      <motion.div animate={{ y: offset }} transition={springs.lyric} className="px-2">
        {data.lines.map((l, i) => {
          const d = Math.abs(i - active);
          const isActive = i === active;
          return (
            <motion.div
              key={i}
              ref={(el) => {
                lineRefs.current[i] = el;
              }}
              onClick={() => api.seek(Math.max(0, l.time))}
              animate={{
                scale: isActive ? 1 : 0.94,
                opacity: isActive ? 1 : userScrolling ? 0.6 : Math.max(0.16, 0.5 - d * 0.08),
                filter: `blur(${isActive || userScrolling ? 0 : Math.min(3.5, d * 0.9)}px)`,
              }}
              transition={{ ...springs.lyric, delay: userScrolling ? 0 : Math.min(d, 6) * 0.03 }}
              whileHover={{ opacity: 0.9, filter: "blur(0px)" }}
              className="origin-left cursor-pointer py-2.5 text-[clamp(22px,2.6vw,34px)] font-extrabold leading-tight tracking-tight"
            >
              {isActive && l.words.length ? (
                l.words.map((w, wi) => (
                  <span
                    key={wi}
                    ref={(el) => {
                      if (el) wordRefs.current.set(`${i}:${wi}`, el);
                    }}
                    className="bg-clip-text text-transparent"
                    style={{
                      backgroundImage: "linear-gradient(90deg,#fff,#fff)",
                      backgroundColor: "rgba(255,255,255,0.35)",
                      backgroundRepeat: "no-repeat",
                      backgroundSize: "0% 100%",
                    }}
                  >
                    {w.text}
                  </span>
                ))
              ) : (
                <span>{l.text || "♪"}</span>
              )}
            </motion.div>
          );
        })}
        <div className="h-[60vh]" />
      </motion.div>
    </div>
  );
}
