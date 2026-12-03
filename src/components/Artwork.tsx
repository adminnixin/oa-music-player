import { motion } from "motion/react";
import { useEffect, useState } from "react";
import { Music2 } from "lucide-react";
import { artUrl, isTauri } from "../lib/api";
import { springs } from "../lib/springs";
import { Squircle } from "./Squircle";

/**
 * Album art. `layoutId` makes it a shared element: when the layout switches between
 * Minimal and Pro, motion measures both positions and springs the same box between them.
 */
export function Artwork({
  path,
  size,
  radius = 22,
  layoutId,
  playing = true,
  className = "",
}: {
  path: string | null | undefined;
  size: number | string;
  radius?: number;
  layoutId?: string;
  playing?: boolean;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [path]);
  const src = path && isTauri ? artUrl(path) : null;

  return (
    <Squircle
      layoutId={layoutId}
      radius={radius}
      transition={{ layout: springs.morph, default: springs.artwork }}
      animate={{ scale: playing ? 1 : 0.86 }}
      className={`relative shrink-0 overflow-hidden bg-white/10 ${className}`}
      style={{
        width: size,
        height: size,
        boxShadow: playing ? "0 30px 80px -20px rgba(0,0,0,0.65)" : "0 14px 40px -18px rgba(0,0,0,0.5)",
      }}
    >
      {src && !failed ? (
        <motion.img
          key={src}
          src={src}
          draggable={false}
          onError={() => setFailed(true)}
          initial={{ opacity: 0, scale: 1.04 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.45 }}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="grid h-full w-full place-items-center bg-gradient-to-br from-white/15 to-white/5">
          <Music2 className="h-1/3 w-1/3 text-white/40" />
        </div>
      )}
    </Squircle>
  );
}
