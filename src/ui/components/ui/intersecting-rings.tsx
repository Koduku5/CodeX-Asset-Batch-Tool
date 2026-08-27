import * as React from "react"
import * as m from "motion/react-m"

import { cn } from "@/lib/utils"

type IntersectingRingsProps = {
  className?: string
  label?: string
  theme?: "dark" | "light"
}

/**
 * Adapted from Amicro's MIT-licensed IntersectingRings loader.
 * The original 48px loader is scaled for compact status slots without changing
 * its paired 3D ring motion.
 */
export function IntersectingRings({
  className,
  label = "运行中",
  theme = "dark",
}: IntersectingRingsProps) {
  const dark = theme === "dark"

  return (
    <span
      role="status"
      aria-label={label}
      className={cn(
        "relative flex size-4 shrink-0 items-center justify-center [perspective:800px]",
        className,
      )}
    >
      <m.div
        className={cn(
          "absolute size-3.5 rounded-full border-[1.5px] border-l-transparent",
          dark
            ? "border-t-white border-r-white/30 border-b-white/10"
            : "border-t-zinc-800 border-r-zinc-800/30 border-b-zinc-800/10",
        )}
        style={{ transformStyle: "preserve-3d" }}
        animate={{ rotateX: 360, rotateY: 180 }}
        transition={{ duration: 2.2, repeat: Infinity, ease: "linear" }}
        aria-hidden="true"
      />
      <m.div
        className={cn(
          "absolute size-3.5 rounded-full border-[1.5px] border-r-transparent",
          dark
            ? "border-b-white border-t-white/30 border-l-white/10"
            : "border-b-zinc-800 border-t-zinc-800/30 border-l-zinc-800/10",
        )}
        style={{ transformStyle: "preserve-3d" }}
        animate={{ rotateX: 180, rotateY: 360 }}
        transition={{ duration: 2.2, repeat: Infinity, ease: "linear" }}
        aria-hidden="true"
      />
    </span>
  )
}
