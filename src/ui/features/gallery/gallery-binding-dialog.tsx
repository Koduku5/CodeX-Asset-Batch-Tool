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
  GalleryImportTarget,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"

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
  externalAssets,
  onChanged,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string | null
  adapter: GalleryAdapterLike
  notify: GalleryNotify
  request: BindingRequest | null
  externalAssets: readonly GalleryAsset[]
  onChanged: () => void | Promise<unknown>
}) {
  const [targets, setTargets] = React.useState<readonly GalleryImportTarget[]>([])
  const [query, setQuery] = React.useState("")
  const [selected, setSelected] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [availableExternalAssets, setAvailableExternalAssets] = React.useState<readonly GalleryAsset[]>(externalAssets)

  React.useEffect(() => {
    if (!open) return
    setSelected("")
    setQuery("")
    setAvailableExternalAssets(externalAssets)
  }, [open, request])

  React.useEffect(() => {
    if (!open || !projectId || !request?.targetAsset) return
    setLoading(true)
    void adapter.listPage({
      projectId,
      types: ["external"],
      query: "",
      limit: 100,
      offset: 0,
      refresh: true,
    }).then((page) => setAvailableExternalAssets(page.assets))
      .catch((error) => notify(safeMessage(error, "读取外部资产失败"), "error"))
      .finally(() => setLoading(false))
  }, [adapter, notify, open, projectId, request])

  React.useEffect(() => {
    if (!open || !projectId || !request || request.targetAsset) return
    const timeout = window.setTimeout(() => {
      setLoading(true)
      void adapter.listImportTargets({ projectId, query, limit: 100, offset: 0 })
        .then((result) => setTargets(result.targets))
        .catch((error) => notify(safeMessage(error, "读取绑定目标失败"), "error"))
        .finally(() => setLoading(false))
    }, 200)
    return () => window.clearTimeout(timeout)
  }, [adapter, notify, open, projectId, query, request])

  const submit = async () => {
    if (!projectId || !request || !selected) return
    let externalAssetId: string
    let targetAssetType: Exclude<GalleryAsset["assetType"], "external">
    let targetAssetId: string
    if (request.targetAsset) {
      const external = availableExternalAssets.find((asset) => asset.assetId === selected)
      if (!external || request.targetAsset.assetType === "external") return
      externalAssetId = external.assetId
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
        {!selectExternal && <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索资产 ID 或名称" />}
        <Select value={selected} onValueChange={setSelected} disabled={saving || loading}>
          <SelectTrigger><SelectValue placeholder={loading ? "正在读取…" : selectExternal ? "选择外部资产" : "选择项目资产"} /></SelectTrigger>
          <SelectContent className="studio-workspace-theme dark">
            {selectExternal
              ? availableExternalAssets.map((asset) => (
                <SelectItem key={asset.assetId} value={asset.assetId}>{asset.assetName} · {asset.assetId}</SelectItem>
              ))
              : targets.map((target) => (
                <SelectItem key={target.assetKey} value={target.assetKey}>
                  {target.assetId} · {target.assetName}{target.hasGalleryImage ? "（已有主图）" : ""}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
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
