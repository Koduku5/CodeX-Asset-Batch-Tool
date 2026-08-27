type GeniePhase = "collapse" | "restore"

type GenieControls = {
  cancel: () => void
  finished: Promise<void>
  restoreSource: () => void
}

type GenieFrame = {
  clipPath: string
  height: number
  left: number
  top: number
  width: number
}

type GenieMotion = {
  finalRect: DOMRect
  initialRect: DOMRect
}

type GeniePoint = {
  x: number
  y: number
}

const CURVE_ROWS = [0, 0.08, 0.18, 0.3, 0.44, 0.6, 0.76, 0.9, 1]
const HORIZONTAL_PULL_END = 0.54
const VERTICAL_PULL_START = 0.34

function clamp(value: number) {
  return Math.min(Math.max(value, 0), 1)
}

function easeOutCubic(value: number) {
  return 1 - Math.pow(1 - value, 3)
}

function easeInOutCubic(value: number) {
  return value < 0.5
    ? 4 * value * value * value
    : 1 - Math.pow(-2 * value + 2, 3) / 2
}

function curveRow(motion: GenieMotion, progress: number, rowProgress: number) {
  const { finalRect, initialRect } = motion
  const axisDistance = finalRect.top - initialRect.top
  const horizontalProgress = easeOutCubic(clamp(progress / HORIZONTAL_PULL_END))
  const verticalProgress = easeInOutCubic(
    clamp((progress - VERTICAL_PULL_START) / (1 - VERTICAL_PULL_START)),
  )
  const translation = verticalProgress * axisDistance
  const farEdgeY = initialRect.top + translation
  // Interpolate the near edge independently between the source and target
  // bottoms. Clamping a translated source bottom to the target bottom makes
  // the nominal 0% frame shorter than the source whenever the target sits
  // above the source bottom; the restore handoff then visibly grows downward.
  const nearEdgeY = initialRect.bottom
    + (finalRect.bottom - initialRect.bottom) * verticalProgress
  const y = farEdgeY * (1 - rowProgress) + nearEdgeY * rowProgress
  const bendProgress = axisDistance === 0
    ? 1
    : easeInOutCubic(clamp((y - initialRect.top) / axisDistance))
  // Delay the horizontal pinch away from the target. Without this shaping,
  // several lower rows reach the 42px target width at once and form a square
  // pipe beneath the funnel instead of continuously bending into the round cap.
  const shapedBendProgress = Math.pow(bendProgress, 2.4)
  const leftTarget = initialRect.left + (finalRect.left - initialRect.left) * horizontalProgress
  const rightTarget = initialRect.right + (finalRect.right - initialRect.right) * horizontalProgress

  return {
    left: initialRect.left + (leftTarget - initialRect.left) * shapedBendProgress,
    right: initialRect.right + (rightTarget - initialRect.right) * shapedBendProgress,
    y,
  }
}

function pointAtY(points: GeniePoint[], y: number): GeniePoint {
  const first = points[0]
  const last = points.at(-1)
  if (!first || !last) return { x: 0, y }
  if (y <= first.y) return { x: first.x, y }
  if (y >= last.y) return { x: last.x, y }

  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]
    const current = points[index]
    if (!previous || !current || current.y < y) continue
    const distance = current.y - previous.y
    const progress = distance <= 0 ? 0 : (y - previous.y) / distance
    return {
      x: previous.x + (current.x - previous.x) * progress,
      y,
    }
  }

  return { x: last.x, y }
}

function trimEdge(points: GeniePoint[], startY: number, endY: number) {
  if (endY <= startY) return [pointAtY(points, startY)]
  return [
    pointAtY(points, startY),
    ...points.filter((point) => point.y > startY && point.y < endY),
    pointAtY(points, endY),
  ]
}

function smoothEdge(points: GeniePoint[]) {
  if (points.length < 2) return ""
  return points.slice(1).map((point, index) => {
    const previous = points[index]
    const next = points[index + 2] ?? point
    const controlX = point.x
    const controlY = point.y
    const endX = index === points.length - 2 ? point.x : (point.x + next.x) / 2
    const endY = index === points.length - 2 ? point.y : (point.y + next.y) / 2
    return `Q ${controlX.toFixed(2)} ${controlY.toFixed(2)} ${endX.toFixed(2)} ${endY.toFixed(2)}`
  }).join(" ")
}

function roundedFunnelPath(rightRows: GeniePoint[], leftRows: GeniePoint[], width: number, height: number) {
  const radius = Math.min(22, height / 2)
  const startY = radius
  const endY = Math.max(startY, height - radius)
  const rightEdge = trimEdge(rightRows, startY, endY)
  const leftEdge = trimEdge(leftRows, startY, endY)
  const rightStart = rightEdge[0] ?? { x: width, y: startY }
  const rightEnd = rightEdge.at(-1) ?? { x: width, y: endY }
  const leftStart = leftEdge[0] ?? { x: 0, y: startY }
  const leftEnd = leftEdge.at(-1) ?? { x: 0, y: endY }
  const topRadius = Math.min(radius, Math.max(0, (rightStart.x - leftStart.x) / 2))
  const bottomRadius = Math.min(radius, Math.max(0, (rightEnd.x - leftEnd.x) / 2))

  return [
    `M ${leftStart.x.toFixed(2)} ${startY.toFixed(2)}`,
    `Q ${leftStart.x.toFixed(2)} 0 ${(leftStart.x + topRadius).toFixed(2)} 0`,
    `L ${(rightStart.x - topRadius).toFixed(2)} 0`,
    `Q ${rightStart.x.toFixed(2)} 0 ${rightStart.x.toFixed(2)} ${startY.toFixed(2)}`,
    smoothEdge(rightEdge),
    `Q ${rightEnd.x.toFixed(2)} ${height.toFixed(2)} ${(rightEnd.x - bottomRadius).toFixed(2)} ${height.toFixed(2)}`,
    `L ${(leftEnd.x + bottomRadius).toFixed(2)} ${height.toFixed(2)}`,
    `Q ${leftEnd.x.toFixed(2)} ${height.toFixed(2)} ${leftEnd.x.toFixed(2)} ${endY.toFixed(2)}`,
    smoothEdge([...leftEdge].reverse()),
    "Z",
  ].filter(Boolean).join(" ")
}

function genieFrame(motion: GenieMotion, progress: number): GenieFrame {
  const rows = CURVE_ROWS.map((row) => curveRow(motion, progress, row))
  const left = Math.min(...rows.map((row) => row.left))
  const right = Math.max(...rows.map((row) => row.right))
  const top = Math.min(...rows.map((row) => row.y))
  const bottom = Math.max(...rows.map((row) => row.y))
  const width = Math.max(1, right - left)
  const height = Math.max(1, bottom - top)
  const rightEdge = rows.map((row) => ({ x: row.right - left, y: row.y - top }))
  const leftEdge = rows.map((row) => ({ x: row.left - left, y: row.y - top }))

  return {
    clipPath: `path("${roundedFunnelPath(rightEdge, leftEdge, width, height)}")`,
    height,
    left,
    top,
    width,
  }
}

function stripCloneIdentity(clone: HTMLElement) {
  clone.removeAttribute("id")
  clone.querySelectorAll<HTMLElement>("[id]").forEach((node) => node.removeAttribute("id"))
  clone.setAttribute("aria-hidden", "true")
  clone.inert = true
}

function createVisualLayer(source: HTMLElement, initialRect: DOMRect) {
  const layer = document.createElement("div")
  const viewport = document.createElement("div")
  const clipper = document.createElement("div")
  const clone = source.cloneNode(true) as HTMLElement

  stripCloneIdentity(clone)
  Object.assign(layer.style, {
    inset: "0",
    overflow: "hidden",
    pointerEvents: "none",
    position: "fixed",
    zIndex: "80",
  })
  Object.assign(viewport.style, {
    height: `${initialRect.height}px`,
    left: "0",
    overflow: "hidden",
    position: "absolute",
    top: "0",
    transformOrigin: "top left",
    width: `${initialRect.width}px`,
  })
  Object.assign(clipper.style, {
    height: "100%",
    inset: "0",
    overflow: "hidden",
    position: "absolute",
    width: "100%",
  })
  Object.assign(clone.style, {
    animation: "none",
    height: `${initialRect.height}px`,
    left: "0",
    margin: "0",
    maxHeight: "none",
    minHeight: "0",
    minWidth: "0",
    opacity: "1",
    pointerEvents: "none",
    position: "absolute",
    top: "0",
    transform: "none",
    transformOrigin: "top left",
    width: `${initialRect.width}px`,
    zIndex: "auto",
  })
  clipper.appendChild(clone)
  viewport.appendChild(clipper)
  layer.appendChild(viewport)
  document.body.appendChild(layer)
  return { clipper, clone, layer, viewport }
}

/**
 * Curved single-clone transition adapted for KA Batch from Aditya Srivastava's
 * MIT-licensed genie-effect control-point approach. No runtime package is loaded.
 */
export function runWorkbenchGenieTransition({
  duration = 720,
  keepSourceHidden = false,
  phase,
  source,
  targetRect,
}: {
  duration?: number
  keepSourceHidden?: boolean
  phase: GeniePhase
  source: HTMLElement
  targetRect: DOMRect
}): GenieControls {
  const initialRect = source.getBoundingClientRect()
  const motion = { initialRect, finalRect: targetRect }
  const visual = createVisualLayer(source, initialRect)
  const originalOpacity = source.style.opacity
  const originalPointerEvents = source.style.pointerEvents
  let animationFrame: number | null = null
  let completed = false
  let sourceRestored = false
  let resolveFinished: () => void = () => undefined
  const finished = new Promise<void>((resolve) => { resolveFinished = resolve })

  const restoreSource = () => {
    if (sourceRestored) return
    sourceRestored = true
    source.style.opacity = originalOpacity
    source.style.pointerEvents = originalPointerEvents
  }

  const settle = (cancelled = false) => {
    if (completed) return
    completed = true
    if (animationFrame !== null) window.cancelAnimationFrame(animationFrame)
    visual.layer.remove()
    if (cancelled || !keepSourceHidden) restoreSource()
    resolveFinished()
  }

  const paint = (progress: number) => {
    const frame = genieFrame(motion, phase === "restore" ? 1 - progress : progress)
    const scaleX = frame.width / Math.max(initialRect.width, 1)
    const scaleY = frame.height / Math.max(initialRect.height, 1)
    const edgeFade = phase === "collapse"
      ? 1 - clamp((progress - 0.82) / 0.18)
      : clamp(progress / 0.18)
    visual.clipper.style.clipPath = frame.clipPath
    // Keep the rounded mask on a separate outer layer. Applying border-radius
    // and polygon clipping to the same element lets the polygon cut the cap
    // square again, which is especially visible at the funnel endpoint.
    visual.viewport.style.borderRadius = "22px"
    visual.viewport.style.height = `${frame.height}px`
    visual.viewport.style.opacity = `${edgeFade}`
    visual.viewport.style.transform = `translate3d(${frame.left}px, ${frame.top}px, 0)`
    visual.viewport.style.width = `${frame.width}px`
    visual.clone.style.transform = `scale(${scaleX}, ${scaleY})`
  }

  source.style.opacity = "0"
  source.style.pointerEvents = "none"
  paint(0)
  const startedAt = performance.now()
  const animate = (timestamp: number) => {
    const progress = clamp((timestamp - startedAt) / duration)
    paint(progress)
    if (progress < 1) {
      animationFrame = window.requestAnimationFrame(animate)
      return
    }
    // Keep the exact 100% geometry alive for one painted frame before the
    // visual clone hands off to the real dock. Removing the clone in this
    // same callback skips that paint, so the last visible clone frame can be
    // a few pixels shorter than the real panel and appear to expand downward.
    animationFrame = window.requestAnimationFrame(() => settle())
  }
  animationFrame = window.requestAnimationFrame(animate)

  return { cancel: () => settle(true), finished, restoreSource }
}
