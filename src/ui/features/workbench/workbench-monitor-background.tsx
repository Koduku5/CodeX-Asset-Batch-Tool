import * as React from "react"

const LazyLightPillar = React.lazy(() => import("@/components/ui/light-pillar"))

export function WorkbenchMonitorBackground({ reduced }: { reduced: boolean }) {
  const [ready, setReady] = React.useState(false)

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

  return (
    <div className="command-monitor-visual" data-testid="monitor-light-pillar" aria-hidden="true">
      {ready && (
        <React.Suspense fallback={null}>
          <LazyLightPillar
            animationDurationMs={3600}
            bottomColor="#FF9FFC"
            glowAmount={0.005}
            intensity={1}
            interactive={false}
            mixBlendMode="normal"
            noiseIntensity={0.5}
            pillarHeight={0.4}
            pillarRotation={0}
            pillarWidth={3}
            quality="medium"
            reducedMotion={reduced}
            rotationSpeed={0.3}
            topColor="#5227FF"
          />
        </React.Suspense>
      )}
    </div>
  )
}
