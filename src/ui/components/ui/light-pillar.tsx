import * as React from "react"
import {
  Color,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three"

import { cn } from "@/lib/utils"

export type LightPillarProps = {
  animationDurationMs?: number
  bottomColor?: string
  className?: string
  glowAmount?: number
  intensity?: number
  interactive?: boolean
  mixBlendMode?: React.CSSProperties["mixBlendMode"]
  noiseIntensity?: number
  pillarHeight?: number
  pillarRotation?: number
  pillarWidth?: number
  quality?: "low" | "medium" | "high"
  reducedMotion?: boolean
  restartSignal?: number
  rotationSpeed?: number
  topColor?: string
}

const vertexShader = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position, 1.0);
  }
`

function colorVector(hex: string) {
  const color = new Color(hex)
  return new Vector3(color.r, color.g, color.b)
}

export default function LightPillar({
  animationDurationMs = Number.POSITIVE_INFINITY,
  bottomColor = "#FF9FFC",
  className,
  glowAmount = 0.005,
  intensity = 1,
  interactive = false,
  mixBlendMode = "screen",
  noiseIntensity = 0.5,
  pillarHeight = 0.4,
  pillarRotation = 0,
  pillarWidth = 3,
  quality = "high",
  reducedMotion = false,
  restartSignal = 0,
  rotationSpeed = 0.3,
  topColor = "#5227FF",
}: LightPillarProps) {
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  const intensityRef = React.useRef(intensity)
  const intensityUpdateRef = React.useRef<((value: number) => void) | null>(null)
  const restartRef = React.useRef<(() => void) | null>(null)
  const rotationSpeedRef = React.useRef(rotationSpeed)
  const [webGLSupported, setWebGLSupported] = React.useState(true)

  React.useEffect(() => {
    intensityRef.current = intensity
    intensityUpdateRef.current?.(intensity)
  }, [intensity])

  React.useEffect(() => {
    rotationSpeedRef.current = rotationSpeed
  }, [rotationSpeed])

  React.useEffect(() => {
    restartRef.current?.()
  }, [restartSignal])

  React.useEffect(() => {
    const container = containerRef.current
    if (!container || !webGLSupported) return

    const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)
    const isLowEndDevice = isMobile || (navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 4)
    const effectiveQuality = isMobile && quality !== "low"
      ? "low"
      : isLowEndDevice && quality === "high"
        ? "medium"
        : quality
    const qualitySettings = {
      low: { iterations: 24, pixelRatio: 0.5, precision: "mediump" as const, stepMultiplier: 1.5, waveIterations: 1 },
      medium: { iterations: 40, pixelRatio: 0.65, precision: "mediump" as const, stepMultiplier: 1.2, waveIterations: 2 },
      high: { iterations: 80, pixelRatio: Math.min(window.devicePixelRatio, 2), precision: "highp" as const, stepMultiplier: 1, waveIterations: 4 },
    }
    const settings = qualitySettings[effectiveQuality]

    let renderer: WebGLRenderer
    try {
      renderer = new WebGLRenderer({
        alpha: true,
        antialias: false,
        depth: false,
        powerPreference: effectiveQuality === "high" ? "high-performance" : "low-power",
        precision: settings.precision,
        stencil: false,
      })
    } catch {
      setWebGLSupported(false)
      return
    }

    const scene = new Scene()
    const camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
    const mouse = new Vector2(0, 0)
    const pillarRotRad = (pillarRotation * Math.PI) / 180
    const fragmentShader = `
      precision ${settings.precision} float;

      uniform float uTime;
      uniform vec2 uResolution;
      uniform vec2 uMouse;
      uniform vec3 uTopColor;
      uniform vec3 uBottomColor;
      uniform float uIntensity;
      uniform bool uInteractive;
      uniform float uGlowAmount;
      uniform float uPillarWidth;
      uniform float uPillarHeight;
      uniform float uNoiseIntensity;
      uniform float uRotCos;
      uniform float uRotSin;
      uniform float uPillarRotCos;
      uniform float uPillarRotSin;
      uniform float uWaveSin;
      uniform float uWaveCos;
      varying vec2 vUv;

      const float STEP_MULT = ${settings.stepMultiplier.toFixed(1)};
      const int MAX_ITER = ${settings.iterations};
      const int WAVE_ITER = ${settings.waveIterations};

      void main() {
        vec2 uv = (vUv * 2.0 - 1.0) * vec2(uResolution.x / uResolution.y, 1.0);
        uv = vec2(uPillarRotCos * uv.x - uPillarRotSin * uv.y, uPillarRotSin * uv.x + uPillarRotCos * uv.y);

        vec3 ro = vec3(0.0, 0.0, -10.0);
        vec3 rd = normalize(vec3(uv, 1.0));

        float rotC = uRotCos;
        float rotS = uRotSin;
        if(uInteractive && (uMouse.x != 0.0 || uMouse.y != 0.0)) {
          float a = uMouse.x * 6.283185;
          rotC = cos(a);
          rotS = sin(a);
        }

        vec3 col = vec3(0.0);
        float t = 0.1;

        for(int i = 0; i < MAX_ITER; i++) {
          vec3 p = ro + rd * t;
          p.xz = vec2(rotC * p.x - rotS * p.z, rotS * p.x + rotC * p.z);

          vec3 q = p;
          q.y = p.y * uPillarHeight + uTime;

          float freq = 1.0;
          float amp = 1.0;
          for(int j = 0; j < WAVE_ITER; j++) {
            q.xz = vec2(uWaveCos * q.x - uWaveSin * q.z, uWaveSin * q.x + uWaveCos * q.z);
            q += cos(q.zxy * freq - uTime * float(j) * 2.0) * amp;
            freq *= 2.0;
            amp *= 0.5;
          }

          float d = length(cos(q.xz)) - 0.2;
          float bound = length(p.xz) - uPillarWidth;
          float k = 4.0;
          float h = max(k - abs(d - bound), 0.0);
          d = max(d, bound) + h * h * 0.0625 / k;
          d = abs(d) * 0.15 + 0.01;

          float grad = clamp((15.0 - p.y) / 30.0, 0.0, 1.0);
          col += mix(uBottomColor, uTopColor, grad) / d;

          t += d * STEP_MULT;
          if(t > 50.0) break;
        }

        float widthNorm = uPillarWidth / 3.0;
        col = tanh(col * uGlowAmount / widthNorm);
        col -= fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) / 15.0 * uNoiseIntensity;
        gl_FragColor = vec4(col * uIntensity, 1.0);
      }
    `

    const material = new ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      fragmentShader,
      transparent: true,
      uniforms: {
        uBottomColor: { value: colorVector(bottomColor) },
        uGlowAmount: { value: glowAmount },
        uIntensity: { value: intensityRef.current },
        uInteractive: { value: interactive },
        uMouse: { value: mouse },
        uNoiseIntensity: { value: noiseIntensity },
        uPillarHeight: { value: pillarHeight },
        uPillarRotCos: { value: Math.cos(pillarRotRad) },
        uPillarRotSin: { value: Math.sin(pillarRotRad) },
        uPillarWidth: { value: pillarWidth },
        uResolution: { value: new Vector2(1, 1) },
        uRotCos: { value: 1 },
        uRotSin: { value: 0 },
        uTime: { value: 0 },
        uTopColor: { value: colorVector(topColor) },
        uWaveCos: { value: Math.cos(0.4) },
        uWaveSin: { value: Math.sin(0.4) },
      },
      vertexShader,
    })
    const geometry = new PlaneGeometry(2, 2)
    const mesh = new Mesh(geometry, material)
    scene.add(mesh)
    renderer.setPixelRatio(settings.pixelRatio)
    renderer.domElement.className = "light-pillar-canvas"
    container.appendChild(renderer.domElement)

    let frame = 0
    let intersecting = true
    let lastFrame = performance.now()
    let mouseMovePending = false
    let resizeFrame = 0
    let running = false
    let time = 0
    let animatedForMs = 0
    const finiteAnimationDuration = Number.isFinite(animationDurationMs)
      ? Math.max(0, animationDurationMs)
      : Number.POSITIVE_INFINITY
    let animationComplete = reducedMotion || finiteAnimationDuration === 0
    const targetFps = effectiveQuality === "high" ? 60 : 30
    const frameTime = 1000 / targetFps

    const resize = () => {
      const width = Math.max(1, container.clientWidth)
      const height = Math.max(1, container.clientHeight)
      renderer.setSize(width, height, false)
      material.uniforms.uResolution.value.set(width, height)
    }

    const render = () => renderer.render(scene, camera)
    intensityUpdateRef.current = (nextIntensity) => {
      material.uniforms.uIntensity.value = nextIntensity
      if (!running) render()
    }

    const animate = (currentTime: number) => {
      if (!running) return
      const delta = currentTime - lastFrame
      if (delta >= frameTime) {
        animatedForMs += delta
        time += Math.min(delta / 1000, 0.05) * rotationSpeedRef.current
        material.uniforms.uIntensity.value = intensityRef.current
        material.uniforms.uTime.value = time
        material.uniforms.uRotCos.value = Math.cos(time * 0.3)
        material.uniforms.uRotSin.value = Math.sin(time * 0.3)
        render()
        lastFrame = currentTime - (delta % frameTime)
        if (animatedForMs >= finiteAnimationDuration) {
          animationComplete = true
          running = false
          container.dataset.animationComplete = "true"
          container.dataset.running = "false"
          return
        }
      }
      frame = window.requestAnimationFrame(animate)
    }

    const syncAnimation = () => {
      const shouldRun = !animationComplete && !reducedMotion && !document.hidden && intersecting
      if (shouldRun === running) return
      running = shouldRun
      container.dataset.running = String(running)
      window.cancelAnimationFrame(frame)
      if (running) {
        lastFrame = performance.now()
        frame = window.requestAnimationFrame(animate)
      } else {
        render()
      }
    }
    restartRef.current = () => {
      if (reducedMotion) return
      animatedForMs = 0
      animationComplete = false
      container.dataset.animationComplete = "false"
      syncAnimation()
    }

    const onMouseMove = (event: MouseEvent) => {
      if (!interactive || mouseMovePending) return
      mouseMovePending = true
      window.requestAnimationFrame(() => {
        mouseMovePending = false
        const rect = container.getBoundingClientRect()
        mouse.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -(((event.clientY - rect.top) / rect.height) * 2 - 1))
      })
    }

    const resizeObserver = new ResizeObserver(() => {
      window.cancelAnimationFrame(resizeFrame)
      resizeFrame = window.requestAnimationFrame(() => {
        resize()
        render()
      })
    })
    resizeObserver.observe(container)

    const intersectionObserver = new IntersectionObserver(([entry]) => {
      intersecting = entry?.isIntersecting ?? true
      syncAnimation()
    })
    intersectionObserver.observe(container)

    const onVisibilityChange = () => syncAnimation()
    document.addEventListener("visibilitychange", onVisibilityChange)
    if (interactive) container.addEventListener("mousemove", onMouseMove, { passive: true })

    resize()
    render()
    syncAnimation()

    return () => {
      running = false
      intensityUpdateRef.current = null
      restartRef.current = null
      window.cancelAnimationFrame(frame)
      window.cancelAnimationFrame(resizeFrame)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      if (interactive) container.removeEventListener("mousemove", onMouseMove)
      intersectionObserver.disconnect()
      resizeObserver.disconnect()
      geometry.dispose()
      material.dispose()
      renderer.dispose()
      renderer.forceContextLoss()
      renderer.domElement.remove()
    }
  }, [animationDurationMs, bottomColor, glowAmount, interactive, noiseIntensity, pillarHeight, pillarRotation, pillarWidth, quality, reducedMotion, topColor, webGLSupported])

  if (!webGLSupported) {
    return <div aria-hidden="true" className={cn("light-pillar-fallback", className)} style={{ mixBlendMode }} />
  }

  return <div ref={containerRef} aria-hidden="true" className={cn("light-pillar-container", className)} style={{ mixBlendMode }} />
}
