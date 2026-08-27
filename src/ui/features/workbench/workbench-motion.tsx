import type { ReactNode } from "react"
import { LazyMotion, MotionConfig, domAnimation } from "motion/react"

export function WorkbenchMotion({ children, reduced }: { children: ReactNode; reduced: boolean }) {
  return (
    <MotionConfig reducedMotion={reduced ? "always" : "user"}>
      <LazyMotion strict features={domAnimation}>{children}</LazyMotion>
    </MotionConfig>
  )
}
