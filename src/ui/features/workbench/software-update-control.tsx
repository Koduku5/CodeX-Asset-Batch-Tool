import * as React from "react"
import { Download, LoaderCircle, RefreshCw, RotateCw } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { type ToastState } from "@/features/workbench/workbench-types"

type Notify = (message: string, tone?: ToastState["tone"]) => void

type UpdateState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "upToDate"
  | "disabled"
  | "error"

type UpdateResponse = {
  state?: string
  message?: string
  currentVersion?: string
  latestVersion?: string | null
  installerBytes?: number | null
  started?: boolean
}

type BridgeEnvelope = {
  ok?: boolean
  data?: UpdateResponse
  error?: { message?: string }
}

type DownloadProgress = {
  stage?: string
  bytesReceived?: number
  totalBytes?: number | null
  percent?: number | null
}

function responseMessage(result: BridgeEnvelope, fallback: string) {
  return result.data?.message || result.error?.message || fallback
}

export function SoftwareUpdateControl({ notify }: { notify: Notify }) {
  const bridge = window.kaDesktopBridge
  const available = typeof bridge?.checkForUpdate === "function"
    && typeof bridge?.downloadUpdate === "function"
    && typeof bridge?.installUpdate === "function"
  const [state, setState] = React.useState<UpdateState>("idle")
  const [currentVersion, setCurrentVersion] = React.useState<string | null>(null)
  const [latestVersion, setLatestVersion] = React.useState<string | null>(null)
  const [progressPercent, setProgressPercent] = React.useState<number | null>(null)
  const busy = React.useRef(false)

  React.useEffect(() => {
    const receiveProgress = (event: Event) => {
      const detail = (event as CustomEvent<DownloadProgress>).detail
      if (!detail || typeof detail !== "object") return
      if (detail.stage !== "installer" && detail.stage !== "completed") return
      const percent = Number(detail.percent)
      setProgressPercent(Number.isFinite(percent)
        ? Math.max(0, Math.min(100, Math.round(percent)))
        : null)
    }
    window.addEventListener("ka-desktop-update-progress", receiveProgress)
    return () => window.removeEventListener("ka-desktop-update-progress", receiveProgress)
  }, [])

  if (!available) return null

  const check = async () => {
    if (busy.current) return
    busy.current = true
    setState("checking")
    setProgressPercent(null)
    try {
      const result = await bridge.checkForUpdate?.() as BridgeEnvelope | undefined
      if (!result?.ok || !result.data) throw new Error(responseMessage(result ?? {}, "检测更新失败"))
      const data = result.data
      setCurrentVersion(data.currentVersion ?? null)
      setLatestVersion(data.latestVersion ?? null)
      if (data.state === "available") {
        setState("available")
        notify(data.message || `发现新版本 v${data.latestVersion}`, "warning")
      } else if (data.state === "upToDate") {
        setState("upToDate")
        notify(data.message || "当前已是最新版本")
      } else if (data.state === "disabled") {
        setState("disabled")
        notify(data.message || "更新检测当前未启用", "warning")
      } else {
        setState("error")
        notify(data.message || "暂时无法检测更新", "error")
      }
    } catch (error) {
      setState("error")
      notify(error instanceof Error ? error.message : "检测更新失败", "error")
    } finally {
      busy.current = false
    }
  }

  const download = async () => {
    if (busy.current) return
    busy.current = true
    setState("downloading")
    setProgressPercent(0)
    try {
      const result = await bridge.downloadUpdate?.() as BridgeEnvelope | undefined
      if (!result?.ok || !result.data) throw new Error(responseMessage(result ?? {}, "下载更新失败"))
      if (result.data.state !== "ready") {
        setState(result.data.state === "cancelled" ? "available" : "error")
        notify(result.data.message || "下载更新失败", result.data.state === "cancelled" ? "warning" : "error")
        return
      }
      setState("ready")
      setProgressPercent(100)
      notify(result.data.message || "更新包已下载并通过校验，请重启安装")
    } catch (error) {
      setState("error")
      notify(error instanceof Error ? error.message : "下载更新失败", "error")
    } finally {
      busy.current = false
    }
  }

  const install = async () => {
    if (busy.current) return
    busy.current = true
    try {
      const result = await bridge.installUpdate?.() as BridgeEnvelope | undefined
      if (!result?.ok || !result.data) throw new Error(responseMessage(result ?? {}, "无法启动更新安装程序"))
      if (result.data.started) {
        setState("installing")
        notify(result.data.message || "正在退出并安装更新")
      } else {
        setState("ready")
        notify(result.data.message || "已取消本次安装", "warning")
      }
    } catch (error) {
      setState("ready")
      notify(error instanceof Error ? error.message : "无法启动更新安装程序", "error")
    } finally {
      busy.current = false
    }
  }

  const action = state === "available"
    ? download
    : state === "ready"
      ? install
      : check
  const label = state === "checking"
    ? "正在检测"
    : state === "available"
      ? `下载 v${latestVersion ?? "新版"}`
      : state === "downloading"
        ? progressPercent == null ? "正在下载" : `下载 ${progressPercent}%`
        : state === "ready"
          ? "重启并安装"
          : state === "installing"
            ? "正在退出"
            : "检查更新"
  const disabled = state === "checking" || state === "downloading" || state === "installing"
  const icon = state === "checking" || state === "downloading" || state === "installing"
    ? <LoaderCircle className="animate-spin" />
    : state === "available"
      ? <Download />
      : state === "ready"
        ? <RotateCw />
        : <RefreshCw />
  const tooltip = state === "available"
    ? `当前 v${currentVersion ?? "未知"}，可更新到 v${latestVersion ?? "未知"}`
    : state === "ready"
      ? `v${latestVersion ?? "新版"} 已下载并通过 SHA-256 校验`
      : "仅在点击后连接公开 Gitea Releases 检查更新"

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant={state === "available" || state === "ready" ? "outline" : "ghost"}
          size="sm"
          className="h-7 gap-1.5 px-2 text-[11px]"
          onClick={() => void action()}
          disabled={disabled}
          aria-label={label}
        >
          {icon}{label}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}
