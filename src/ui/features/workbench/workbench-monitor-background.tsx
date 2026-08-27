import * as React from "react"

import type { WorkbenchMotionLevel } from "@/features/workbench/workbench-shell"

const LazyLightPillar = React.lazy(() => import("@/components/ui/light-pillar"))

export function WorkbenchMonitorBackground({ motionLevel, reduced }: { motionLevel: WorkbenchMotionLevel; reduced: boolean }) {
  const [ready, setReady] = React.useState(false)
  const [restartSignal, setRestartSignal] = React.useState(0)
  const visualRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (reduced) {
      setReady(false)
      return
    }
    if (typeof window.requestIdleCallback === "function") {
      const idleId = window.requestIdleCallback(() => setReady(true), { timeout: 900 })
      return () => window.cancelIdleCallback(idleId)
    }
    const timeoutId = window.setTimeout(() => setReady(true), 250)
    return () => window.clearTimeout(timeoutId)
  }, [reduced])

  React.useEffect(() => {
    if (!ready || reduced) return
    const activityRoot = visualRef.current?.closest<HTMLElement>(".command-root")
    if (!activityRoot) return
    let lastRestartAt = 0
    const restartFromActivity = () => {
      const now = performance.now()
      if (now - lastRestartAt < 500) return
      lastRestartAt = now
      setRestartSignal((value) => value + 1)
    }
    activityRoot.addEventListener("pointerdown", restartFromActivity, { passive: true })
    activityRoot.addEventListener("keydown", restartFromActivity)
    activityRoot.addEventListener("wheel", restartFromActivity, { passive: true })
    return () => {
      activityRoot.removeEventListener("pointerdown", restartFromActivity)
      activityRoot.removeEventListener("keydown", restartFromActivity)
      activityRoot.removeEventListener("wheel", restartFromActivity)
    }
  }, [ready, reduced])

  return (
    <div ref={visualRef} className="command-monitor-visual" data-testid="monitor-light-pillar" aria-hidden="true">
      {ready && (
        <React.Suspense fallback={null}>
          <LazyLightPillar
            animationDurationMs={15_000}
            bottomColor="#FF9FFC"
            glowAmount={0.005}
            intensity={motionLevel === "soft" ? 0.92 : motionLevel === "vivid" ? 1.08 : 1}
            interactive={false}
            mixBlendMode="normal"
            noiseIntensity={0.5}
            pillarHeight={0.4}
            pillarRotation={0}
            pillarWidth={3}
            quality="medium"
            reducedMotion={reduced}
            restartSignal={restartSignal}
            rotationSpeed={motionLevel === "soft" ? 0.2 : motionLevel === "vivid" ? 0.42 : 0.3}
            topColor="#5227FF"
          />
        </React.Suspense>
      )}
    </div>
  )
}
