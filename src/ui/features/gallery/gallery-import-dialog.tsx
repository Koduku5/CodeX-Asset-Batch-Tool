import * as React from "react"
import { CheckCircle2, ImagePlus, LoaderCircle, Upload, XCircle } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  GALLERY_ASSET_LABELS,
  GALLERY_ASSET_TYPES,
} from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryAssetType,
  GalleryImportTarget,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import type { FileSelectionRequest } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"

type ImportMode = "external" | "bound"
type FormalAssetType = Exclude<GalleryAssetType, "external">
type TargetTypeFilter = FormalAssetType | "all"
type ImportStatus = "waiting" | "uploading" | "success" | "failed"
type ImportRow = {
  file: File
  importId: string
  targetKey: string
  status: ImportStatus
  error: string
}

const targetKey = (target: Pick<GalleryImportTarget, "assetType" | "assetId">) =>
  `${target.assetType}\u0000${target.assetId}`

const targetTypeOptions = GALLERY_ASSET_TYPES.filter(
  (option): option is { value: FormalAssetType; label: string } => option.value !== "external",
)

const statusLabel: Record<ImportStatus, string> = {
  waiting: "等待上传",
  uploading: "正在规范化并导入",
  success: "导入成功",
  failed: "导入失败",
}

export function GalleryImportDialog({
  open,
  onOpenChange,
  projectId,
  adapter,
  notify,
  boundAsset = null,
  fileSelectionRequest = null,
  onFileSelectionRequestHandled,
  onChanged,
  onContinueDerivation,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  adapter: Pick<GalleryAdapterLike, "importGalleryImage" | "listImportTargets">
  notify: GalleryNotify
  boundAsset?: GalleryAsset | null
  fileSelectionRequest?: FileSelectionRequest | null
  onFileSelectionRequestHandled?: (requestId: number) => void
  onChanged: (result: {
    mode: ImportMode
    imageIds: readonly string[]
    assetIds: readonly string[]
  }) => void | Promise<unknown>
  onContinueDerivation: (imageIds: readonly string[]) => void
}) {
  const [rows, setRows] = React.useState<ImportRow[]>([])
  const [targets, setTargets] = React.useState<readonly GalleryImportTarget[]>([])
  const [selectedTargets, setSelectedTargets] = React.useState<Readonly<Record<string, GalleryImportTarget>>>({})
  const [mode, setMode] = React.useState<ImportMode>(boundAsset ? "bound" : "external")
  const [policy, setPolicy] = React.useState({ allowExternal: true, allowBound: false })
  const [catalogMessage, setCatalogMessage] = React.useState("")
  const [query, setQuery] = React.useState("")
  const [targetType, setTargetType] = React.useState<TargetTypeFilter>("all")
  const [nextTargetOffset, setNextTargetOffset] = React.useState<number | null>(null)
  const [targetGeneration, setTargetGeneration] = React.useState<string | null>(null)
  const [targetReloadVersion, setTargetReloadVersion] = React.useState(0)
  const [loadingTargets, setLoadingTargets] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const [externalDerivationImageIds, setExternalDerivationImageIds] = React.useState<readonly string[]>([])
  const contentRef = React.useRef<HTMLDivElement>(null)
  const returnFocusRef = React.useRef<HTMLElement | null>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const handledFileSelectionRequestRef = React.useRef(0)
  const targetRequest = React.useRef(0)
  const [readScope] = React.useState(createGalleryReadScope)

  const rememberFocus = () => {
    const active = document.activeElement
    if (!returnFocusRef.current && active instanceof HTMLElement
      && !contentRef.current?.contains(active)) returnFocusRef.current = active
  }
  const restoreFocus = (event: Event) => {
    event.preventDefault()
    const target = returnFocusRef.current
    returnFocusRef.current = null
    if (target?.isConnected) target.focus()
  }

  const fixedTarget = React.useMemo<GalleryImportTarget | null>(() => {
    if (!boundAsset || boundAsset.assetType === "external") return null
    return {
      assetKey: `${boundAsset.assetType}:${boundAsset.assetId}`,
      assetType: boundAsset.assetType,
      assetId: boundAsset.assetId,
      assetName: boundAsset.assetName,
      hasGalleryImage: true,
    }
  }, [boundAsset])

  React.useEffect(() => {
    if (!open) return
    setRows([])
    setSelectedTargets({})
    setQuery("")
    setTargetType("all")
    setNextTargetOffset(null)
    setTargetGeneration(null)
    setExternalDerivationImageIds([])
    if (fixedTarget) {
      setTargets([fixedTarget])
      setPolicy({ allowExternal: false, allowBound: true })
      setMode("bound")
      setCatalogMessage("")
      setNextTargetOffset(null)
      return
    }
    if (!projectId) return
    const requestId = ++targetRequest.current
    const read = readScope.start("targets")
    setLoadingTargets(true)
    void adapter.listImportTargets({ projectId, limit: 100, offset: 0, signal: read.signal }).then((result) => {
      if (requestId !== targetRequest.current) return
      setTargets(result.targets)
      setNextTargetOffset(result.page.nextOffset)
      setTargetGeneration(result.generation)
      setPolicy({
        allowExternal: result.importPolicy.allowExternal,
        allowBound: result.importPolicy.allowBound,
      })
      setMode(result.importPolicy.defaultMode)
      setCatalogMessage(result.message ?? "")
    }).catch((error) => {
      if (requestId === targetRequest.current) notify(safeMessage(error, "读取可绑定资产失败"), "error")
    }).finally(() => {
      read.finish()
      if (requestId === targetRequest.current) setLoadingTargets(false)
    })
    return () => { targetRequest.current += 1; readScope.cancel("targets") }
  }, [adapter, fixedTarget, notify, open, projectId, readScope])

  React.useEffect(() => {
    if (!open || fixedTarget || !projectId || !policy.allowBound) return
    const requestId = ++targetRequest.current
    setNextTargetOffset(null)
    setTargetGeneration(null)
    const timeout = window.setTimeout(() => {
      const read = readScope.start("targets")
      setLoadingTargets(true)
      void adapter.listImportTargets({
        projectId,
        query,
        assetType: targetType === "all" ? null : targetType,
        limit: 100,
        offset: 0,
        signal: read.signal,
      }).then((result) => {
        if (requestId !== targetRequest.current) return
        setTargets(result.targets)
        setNextTargetOffset(result.page.nextOffset)
        setTargetGeneration(result.generation)
        setPolicy({
          allowExternal: result.importPolicy.allowExternal,
          allowBound: result.importPolicy.allowBound,
        })
        setCatalogMessage(result.message ?? "")
        if (!result.importPolicy.allowBound) setMode("external")
      }).catch((error) => {
        if (requestId === targetRequest.current) notify(safeMessage(error, "搜索绑定资产失败"), "error")
      }).finally(() => {
        read.finish()
        if (requestId === targetRequest.current) setLoadingTargets(false)
      })
    }, 250)
    return () => {
      targetRequest.current += 1
      readScope.cancel("targets")
      window.clearTimeout(timeout)
    }
  }, [adapter, fixedTarget, notify, open, policy.allowBound, projectId, query, readScope, targetReloadVersion, targetType])

  const loadMoreTargets = async () => {
    if (!projectId || nextTargetOffset === null || !targetGeneration || loadingTargets) return
    const requestId = ++targetRequest.current
    const read = readScope.start("targets")
    setLoadingTargets(true)
    try {
      const result = await adapter.listImportTargets({
        projectId,
        query,
        assetType: targetType === "all" ? null : targetType,
        limit: 100,
        offset: nextTargetOffset,
        expectedGeneration: targetGeneration,
        signal: read.signal,
      })
      if (requestId !== targetRequest.current) return
      const existing = new Set(targets.map(targetKey))
      if (result.targets.some((target) => existing.has(targetKey(target)))) {
        throw new Error("绑定目标分页返回了重复条目")
      }
      setTargets((current) => [...current, ...result.targets])
      setNextTargetOffset(result.page.nextOffset)
    } catch (error) {
      if (requestId !== targetRequest.current) return
      if ((error as { code?: string })?.code === "GALLERY_IMPORT_TARGETS_CHANGED") {
        notify("当前正式资产目录已变化，正在重新加载", "error")
        setTargetReloadVersion((value) => value + 1)
        return
      }
      notify(safeMessage(error, "继续读取绑定资产失败"), "error")
    } finally {
      read.finish()
      if (requestId === targetRequest.current) setLoadingTargets(false)
    }
  }

  const addFiles = (files: FileList | readonly File[] | null) => {
    const selected = [...(files ?? [])].slice(0, Math.max(0, 50 - rows.length))
    const defaultTarget = fixedTarget ? targetKey(fixedTarget) : ""
    setRows((current) => [...current, ...selected.map((file) => ({
      file,
      importId: createGalleryRequestId(),
      targetKey: defaultTarget,
      status: "waiting" as const,
      error: "",
    }))])
    if (inputRef.current) inputRef.current.value = ""
  }

  React.useEffect(() => {
    if (!open || !fileSelectionRequest) return
    if (handledFileSelectionRequestRef.current === fileSelectionRequest.id) return
    handledFileSelectionRequestRef.current = fileSelectionRequest.id
    addFiles(fileSelectionRequest.files)
    onFileSelectionRequestHandled?.(fileSelectionRequest.id)
  }, [fileSelectionRequest, onFileSelectionRequestHandled, open])

  const updateRow = (importId: string, patch: Partial<ImportRow>) => {
    setRows((current) => current.map((row) => row.importId === importId
      ? { ...row, ...patch }
      : row))
  }

  const upload = async () => {
    if (!projectId || running) return
    const pending = rows.filter((row) => row.status !== "success")
    if (!pending.length) return
    if (mode === "bound" && pending.some((row) => !row.targetKey)) {
      notify("请为每张待导入图片选择绑定资产", "warning")
      return
    }
    setRunning(true)
    let cursor = 0
    let success = 0
    const importedImageIds: string[] = []
    const importedAssetIds: string[] = []
    const worker = async () => {
      while (cursor < pending.length) {
        const row = pending[cursor++]!
        updateRow(row.importId, { status: "uploading", error: "" })
        const target = fixedTarget
          ?? selectedTargets[row.importId]
          ?? targets.find((item) => targetKey(item) === row.targetKey)
        try {
          const result = await adapter.importGalleryImage({
            projectId,
            file: row.file,
            importId: row.importId,
            mode,
            ...(mode === "bound" && target ? {
              targetAssetType: target.assetType,
              targetAssetId: target.assetId,
            } : {}),
          }) as { imageId?: unknown; assetId?: unknown }
          success += 1
          if (typeof result.imageId === "string") importedImageIds.push(result.imageId)
          if (typeof result.assetId === "string") importedAssetIds.push(result.assetId)
          updateRow(row.importId, { status: "success", error: "" })
        } catch (error) {
          updateRow(row.importId, {
            status: "failed",
            error: safeMessage(error, "导入失败"),
          })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker))
    setRunning(false)
    if (success) {
      notify(`已成功导入 ${success} 张图片`)
      if (mode === "external" && importedImageIds.length) {
        setExternalDerivationImageIds((current) => (
          [...new Set([...current, ...importedImageIds])]
        ))
      }
      await onChanged({
        mode,
        imageIds: importedImageIds,
        assetIds: [...new Set(importedAssetIds)],
      })
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !running && onOpenChange(next)}>
      <DialogContent
        ref={contentRef}
        onOpenAutoFocus={rememberFocus}
        onCloseAutoFocus={restoreFocus}
        className="studio-control-theme studio-workspace-theme dark max-w-3xl"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><ImagePlus />导入图片到当前项目</DialogTitle>
          <DialogDescription>
            支持 PNG、JPG/JPEG、BMP、WebP；单张不超过 20 MiB，最多一次选择 50 张。
          </DialogDescription>
        </DialogHeader>

        {!fixedTarget && (
          <div className="grid gap-2 sm:grid-cols-2">
            <Button
              type="button"
              variant={mode === "external" ? "default" : "outline"}
              disabled={!policy.allowExternal || running}
              onClick={() => setMode("external")}
            >
              导入为外部资产
            </Button>
            <Button
              type="button"
              variant={mode === "bound" ? "default" : "outline"}
              disabled={!policy.allowBound || running}
              onClick={() => setMode("bound")}
            >
              绑定项目资产
            </Button>
          </div>
        )}

        {catalogMessage && <p className="rounded-md border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">{catalogMessage}</p>}
        {mode === "bound" && !fixedTarget && (
          <div className="grid gap-2 sm:grid-cols-[12rem_minmax(0,1fr)]">
            <Select
              value={targetType}
              onValueChange={(value) => setTargetType(value as TargetTypeFilter)}
              disabled={running}
            >
              <SelectTrigger><SelectValue placeholder="筛选资产类别" /></SelectTrigger>
              <SelectContent className="studio-workspace-theme dark">
                <SelectItem value="all">全部类别</SelectItem>
                {targetTypeOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索资产 ID 或名称" />
          </div>
        )}

        <input
          ref={inputRef}
          type="file"
          accept=".png,.jpg,.jpeg,.bmp,.webp,image/png,image/jpeg,image/bmp,image/webp"
          multiple
          className="hidden"
          onChange={(event) => addFiles(event.target.files)}
        />
        <Button type="button" variant="outline" onClick={() => inputRef.current?.click()} disabled={running || rows.length >= 50}>
          <Upload />选择图片（{rows.length}/50）
        </Button>

        <div className="max-h-[45dvh] space-y-2 overflow-y-auto pr-1">
          {rows.map((row) => (
            <div key={row.importId} className="grid gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(14rem,1fr)_auto] sm:items-center">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium" title={row.file.name}>{row.file.name}</p>
                <p className="text-[10px] text-muted-foreground">{(row.file.size / 1024 / 1024).toFixed(2)} MiB</p>
              </div>
              {mode === "bound" ? (
                fixedTarget ? (
                  <p className="text-xs">{GALLERY_ASSET_LABELS[fixedTarget.assetType]} · {fixedTarget.assetId} · {fixedTarget.assetName}</p>
                ) : (
                  <Select
                    value={row.targetKey}
                    onValueChange={(value) => {
                      updateRow(row.importId, { targetKey: value })
                      const selected = targets.find((target) => targetKey(target) === value)
                      if (selected) setSelectedTargets((current) => ({
                        ...current,
                        [row.importId]: selected,
                      }))
                    }}
                    disabled={running || loadingTargets}
                  >
                    <SelectTrigger><SelectValue placeholder="选择绑定资产" /></SelectTrigger>
                    <SelectContent className="studio-workspace-theme dark">
                      {selectedTargets[row.importId]
                        && !targets.some((target) => targetKey(target) === row.targetKey) && (
                        <SelectItem value={row.targetKey}>
                          {GALLERY_ASSET_LABELS[selectedTargets[row.importId]!.assetType]} · {selectedTargets[row.importId]!.assetId} · {selectedTargets[row.importId]!.assetName}
                        </SelectItem>
                      )}
                      {targets.map((target) => (
                        <SelectItem key={targetKey(target)} value={targetKey(target)}>
                          {GALLERY_ASSET_LABELS[target.assetType]} · {target.assetId} · {target.assetName}{target.hasGalleryImage ? "（已有主图）" : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )
              ) : <span className="text-xs text-muted-foreground">将建立独立外部资产卡片</span>}
              <div className="flex items-center justify-end gap-2">
                {row.status === "uploading" && <LoaderCircle className="size-4 animate-spin" />}
                {row.status === "success" && <CheckCircle2 className="size-4 text-success" />}
                {row.status === "failed" && <XCircle className="size-4 text-destructive" />}
                <Badge variant={row.status === "failed" ? "destructive" : "outline"}>{statusLabel[row.status]}</Badge>
              </div>
              {row.error && <p role="alert" className="text-xs text-destructive sm:col-span-3">{row.error}</p>}
            </div>
          ))}
          {mode === "bound" && !fixedTarget && nextTargetOffset !== null && (
            <Button
              type="button"
              variant="outline"
              className="w-full"
              disabled={running || loadingTargets}
              onClick={() => void loadMoreTargets()}
            >
              {loadingTargets && <LoaderCircle className="animate-spin" />}
              加载更多绑定资产
            </Button>
          )}
          {!rows.length && <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">选择本地图片后，可逐张指定归属并以 3 路并发导入。</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={running}>关闭</Button>
          {externalDerivationImageIds.length > 0 && (
            <Button
              variant="outline"
              onClick={() => onContinueDerivation(externalDerivationImageIds)}
              disabled={running}
            >
              继续衍生生成（{externalDerivationImageIds.length}）
            </Button>
          )}
          <Button onClick={() => void upload()} disabled={running || !rows.some((row) => row.status !== "success")}>
            {running && <LoaderCircle className="animate-spin" />}
            开始导入
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
