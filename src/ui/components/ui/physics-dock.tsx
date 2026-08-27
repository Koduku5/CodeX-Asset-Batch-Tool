import * as React from "react"
import { useMotionValue, useReducedMotion, useSpring, useTransform, type MotionValue } from "motion/react"
import * as m from "motion/react-m"

import { cn } from "@/lib/utils"

export function usePhysicsDockPointer(enabled = true) {
  const pointerY = useMotionValue(Infinity)

  return {
    pointerY,
    pointerHandlers: enabled ? {
      onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => pointerY.set(event.clientY),
      onPointerLeave: () => pointerY.set(Infinity),
      onPointerCancel: () => pointerY.set(Infinity),
    } : {},
  }
}

type PhysicsDockMotionRowProps = React.ComponentPropsWithoutRef<typeof m.div> & {
  enabled?: boolean
  pointerY: MotionValue<number>
}

/**
 * Amicro Physics Dock proximity motion, adapted for the existing full-width
 * prompt-field rows. It deliberately changes only transform values: the
 * original labels, editors, controls and drag semantics stay untouched.
 */
export const PhysicsDockMotionRow = React.forwardRef<HTMLDivElement, PhysicsDockMotionRowProps>(
  function PhysicsDockMotionRow({ children, className, enabled = true, pointerY, ...props }, forwardedRef) {
    const rowRef = React.useRef<HTMLDivElement | null>(null)
    const reducedMotion = useReducedMotion() === true
    const distance = useTransform(pointerY, (clientY) => {
      const bounds = rowRef.current?.getBoundingClientRect()
      if (!bounds || !Number.isFinite(clientY)) return 999
      return clientY - bounds.y - bounds.height / 2
    })
    const scaleTarget = useTransform(
      distance,
      [-120, -64, 0, 64, 120],
      reducedMotion || !enabled ? [1, 1, 1, 1, 1] : [1, 1.006, 1.022, 1.006, 1],
    )
    const xTarget = useTransform(
      distance,
      [-120, -64, 0, 64, 120],
      reducedMotion || !enabled ? [0, 0, 0, 0, 0] : [0, 2, 7, 2, 0],
    )
    const scale = useSpring(scaleTarget, { mass: 0.12, stiffness: 260, damping: 20 })
    const x = useSpring(xTarget, { mass: 0.12, stiffness: 260, damping: 20 })

    return (
      <m.div
        {...props}
        ref={(node) => {
          rowRef.current = node
          if (typeof forwardedRef === "function") forwardedRef(node)
          else if (forwardedRef) forwardedRef.current = node
        }}
        className={cn("relative origin-center", className)}
        style={{ x, scale, ...props.style }}
      >
        {children}
      </m.div>
    )
  },
)
