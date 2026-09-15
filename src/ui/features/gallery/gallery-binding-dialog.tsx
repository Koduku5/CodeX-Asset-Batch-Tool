import * as React from "react"
import { Link2, LoaderCircle } from "lucide-react"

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
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryBrowseItem,
  GalleryImportTarget,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

type BindingRequest =
  | { externalAssetId: string; targetAsset: null }
  | { externalAssetId: null; targetAsset: GalleryAsset }

export function GalleryBindingDialog({
  open,
  onOpenChange,
  projectId,
  adapter,
  notify,
  request,
  onChanged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  adapter: Pick<GalleryAdapterLike, "bindExternalAsset" | "listBrowsePage" | "listImportTargets">
  notify: GalleryNotify
  request: BindingRequest | null
  onChanged: () => void | Promise<unknown>
}) {
  const [targets, setTargets] = React.useState<readonly GalleryImportTarget[]>([])
  const [externalCandidates, setExternalCandidates] = React.useState<readonly GalleryBrowseItem[]>([])
  const [query, setQuery] = React.useState("")
  const [selected, setSelected] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [generation, setGeneration] = React.useState<string | null>(null)
  const [nextOffset, setNextOffset] = React.useState<number | null>(null)
  const [reloadVersion, setReloadVersion] = React.useState(0)
  const requestVersion = React.useRef(0)
  const [readScope] = React.useState(createGalleryReadScope)

  React.useEffect(() => {
    if (!open) return
    setSelected("")
    setQuery("")
    setTargets([])
    setExternalCandidates([])
    setGeneration(null)
    setNextOffset(null)
  }, [open, request])

  React.useEffect(() => {
    if (!open || !projectId || !request) return
    const requestId = ++requestVersion.current
    setSelected("")
    setGeneration(null)
    setNextOffset(null)
    const timeout = window.setTimeout(() => {
      const read = readScope.start("candidates")
      setLoading(true)
      const reading = request.targetAsset
        ? adapter.listBrowsePage({
            projectId,
            types: ["external"],
            query,
            view: "styles",
            limit: 100,
            offset: 0,
            signal: read.signal,
          }).then((result) => ({
            generation: result.generation,
            nextOffset: result.page.nextOffset,
            externalCandidates: result.items,
          }))
        : adapter.listImportTargets({ projectId, query, limit: 100, offset: 0, signal: read.signal })
          .then((result) => ({
            generation: result.generation,
            nextOffset: result.page.nextOffset,
            targets: result.targets,
          }))
      void reading.then((result) => {
        if (requestId !== requestVersion.current) return
        setGeneration(result.generation)
        setNextOffset(result.nextOffset)
        if ("targets" in result) setTargets(result.targets)
        else setExternalCandidates(result.externalCandidates)
      }).catch((error) => {
        if (requestId === requestVersion.current) {
          notify(safeMessage(error, request.targetAsset ? "读取外部资产失败" : "读取绑定目标失败"), "error")
        }
      }).finally(() => {
        read.finish()
        if (requestId === requestVersion.current) setLoading(false)
      })
    }, 200)
    return () => {
      requestVersion.current += 1
      readScope.cancel("candidates")
      window.clearTimeout(timeout)
    }
  }, [adapter, notify, open, projectId, query, readScope, reloadVersion, request])

  const loadMore = async () => {
    if (!projectId || !request || nextOffset === null || !generation || loading) return
    const requestId = ++requestVersion.current
    const read = readScope.start("candidates")
    setLoading(true)
    try {
      if (request.targetAsset) {
        const result = await adapter.listBrowsePage({
          projectId,
          types: ["external"],
          query,
          view: "styles",
          limit: 100,
          offset: nextOffset,
          expectedGeneration: generation,
          signal: read.signal,
        })
        if (requestId !== requestVersion.current) return
        const existing = new Set(externalCandidates.map((item) => item.galleryStyleId))
        if (result.items.some((item) => existing.has(item.galleryStyleId))) {
          throw new Error("外部资产分页返回了重复条目")
        }
        setExternalCandidates((current) => [...current, ...result.items])
        setNextOffset(result.page.nextOffset)
      } else {
        const result = await adapter.listImportTargets({
          projectId,
          query,
          limit: 100,
          offset: nextOffset,
          expectedGeneration: generation,
          signal: read.signal,
        })
        if (requestId !== requestVersion.current) return
        const existing = new Set(targets.map((item) => item.assetKey))
        if (result.targets.some((item) => existing.has(item.assetKey))) {
          throw new Error("绑定目标分页返回了重复条目")
        }
        setTargets((current) => [...current, ...result.targets])
        setNextOffset(result.page.nextOffset)
      }
    } catch (error) {
      if (requestId !== requestVersion.current) return
      if (["GALLERY_BROWSE_GENERATION_CHANGED", "GALLERY_IMPORT_TARGETS_CHANGED"]
        .includes((error as { code?: string })?.code ?? "")) {
        notify("候选目录已变化，正在重新加载", "error")
        setReloadVersion((value) => value + 1)
        return
      }
      notify(safeMessage(error, "继续读取绑定候选失败"), "error")
    } finally {
      read.finish()
      if (requestId === requestVersion.current) setLoading(false)
    }
  }

  const submit = async () => {
    if (!projectId || !request || !selected) return
    let externalAssetId: string
    let targetAssetType: Exclude<GalleryAsset["assetType"], "external">
    let targetAssetId: string
    if (request.targetAsset) {
      const external = externalCandidates.find((asset) => (
        (asset.assetId ?? asset.imageAssetId) === selected
      ))
      if (!external || request.targetAsset.assetType === "external") return
      externalAssetId = external.assetId ?? external.imageAssetId
      targetAssetType = request.targetAsset.assetType
      targetAssetId = request.targetAsset.assetId
    } else {
      const target = targets.find((item) => item.assetKey === selected)
      if (!target) return
      externalAssetId = request.externalAssetId
      targetAssetType = target.assetType
      targetAssetId = target.assetId
    }
    setSaving(true)
    try {
      await adapter.bindExternalAsset({
        projectId,
        externalAssetId,
        targetAssetType,
        targetAssetId,
      })
      notify("外部图片版本链已绑定到项目资产，原外部资产卡片已隐藏")
      onOpenChange(false)
      await onChanged()
    } catch (error) {
      notify(safeMessage(error, "绑定外部资产失败"), "error")
    } finally {
      setSaving(false)
    }
  }

  if (!request) return null
  const selectExternal = Boolean(request.targetAsset)

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent className="studio-control-theme studio-workspace-theme dark">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Link2 />绑定外部资产</DialogTitle>
          <DialogDescription>
            {selectExternal
              ? `选择一个外部资产，将其整条图片版本链移动到“${request.targetAsset?.assetName}”的历史中。`
              : "绑定后原外部资产卡片会隐藏，图片来源仍永久标记为外部导入。"}
          </DialogDescription>
        </DialogHeader>
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={selectExternal ? "搜索全部外部资产" : "搜索资产 ID 或名称"} />
        <Select value={selected} onValueChange={setSelected} disabled={saving || loading}>
          <SelectTrigger><SelectValue placeholder={loading ? "正在读取…" : selectExternal ? "选择外部资产" : "选择项目资产"} /></SelectTrigger>
          <SelectContent className="studio-workspace-theme dark">
            {selectExternal
              ? externalCandidates.map((asset) => (
                <SelectItem key={asset.galleryStyleId} value={asset.assetId ?? asset.imageAssetId}>
                  {asset.entity.name === asset.name ? asset.name : `${asset.entity.name} · ${asset.name}`} · {asset.assetId ?? asset.imageAssetId}
                </SelectItem>
              ))
              : targets.map((target) => (
                <SelectItem key={target.assetKey} value={target.assetKey}>
                  {target.assetId} · {target.assetName}{target.hasGalleryImage ? "（已有主图）" : ""}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
        {nextOffset !== null && (
          <Button type="button" variant="outline" disabled={loading || saving} onClick={() => void loadMore()}>
            {loading && <LoaderCircle className="animate-spin" />}加载更多候选
          </Button>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>取消</Button>
          <Button onClick={() => void submit()} disabled={!selected || saving}>
            {saving && <LoaderCircle className="animate-spin" />}确认绑定
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
