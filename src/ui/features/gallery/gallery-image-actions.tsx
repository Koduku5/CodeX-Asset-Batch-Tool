import * as React from "react"
import { ImagePlus, Link2, MoreHorizontal, Trash2, Unlink } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { GalleryAsset, GalleryVersion } from "./gallery-types"

export type GalleryDeleteScope = "single" | "branch" | "asset"

export function GalleryImageActions({ asset, version, onDelete, onImportVersion, onBindExternal, onChooseExternal, onUnbindExternal }: {
  asset: GalleryAsset; version: GalleryVersion
  onDelete: (asset: GalleryAsset, imageId: string, scope: GalleryDeleteScope) => void
  onImportVersion: (asset: GalleryAsset) => void
  onBindExternal: (asset: GalleryAsset) => void
  onChooseExternal: (asset: GalleryAsset) => void
  onUnbindExternal: (externalAssetId: string) => void
}) {
  const disclosure = React.useRef<HTMLDetailsElement>(null)
  const close = () => {
    if (!disclosure.current) return
    disclosure.current.open = false
    disclosure.current.querySelector("summary")?.focus()
  }
  const run = (action: () => void) => { close(); action() }
  const formal = asset.assetType !== "external" && !asset.assetId.startsWith("style-")
  return <details ref={disclosure} className="group rounded-xl border bg-muted/10" onKeyDown={(event) => {
    if (event.key === "Escape" && disclosure.current?.open) { event.preventDefault(); event.stopPropagation(); close() }
  }}>
    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
      更多操作<MoreHorizontal className="size-4" />
    </summary>
    <div className="space-y-3 border-t p-3">
      <section aria-label="所选图片管理" className="space-y-1">
        <h3 className="px-2 text-[10px] text-muted-foreground">这张图片</h3>
        <Button variant="ghost" size="sm" className="h-auto w-full justify-start whitespace-normal text-left text-destructive" onClick={() => run(() => onDelete(asset, version.imageId, "single"))}><Trash2 />仅删除这张</Button>
        <Button variant="ghost" size="sm" className="h-auto w-full justify-start whitespace-normal text-left text-destructive" onClick={() => run(() => onDelete(asset, version.imageId, "branch"))}><Trash2 />删除这张及后续返修</Button>
      </section>
      <section aria-label="资产图片管理" className="space-y-1 border-t pt-3">
        <h3 className="px-2 text-[10px] text-muted-foreground">{asset.assetName} · 资产图片</h3>
        {formal && <>
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => run(() => onImportVersion(asset))}><ImagePlus />导入主图版本</Button>
          <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => run(() => onChooseExternal(asset))}><Link2 />从外部资产选择</Button>
        </>}
        <Button variant="ghost" size="sm" className="h-auto w-full justify-start whitespace-normal text-left text-destructive" onClick={() => run(() => onDelete(asset, version.imageId, "asset"))}><Trash2 />删除资产全部图片</Button>
      </section>
      {(asset.assetType === "external" || (version.binding && version.storageAssetId?.startsWith("external-"))) && <section aria-label="外部图片绑定管理" className="space-y-1 border-t pt-3">
        <h3 className="px-2 text-[10px] text-muted-foreground">外部图片绑定</h3>
        {asset.assetType === "external" && <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => run(() => onBindExternal(asset))}><Link2 />绑定项目资产</Button>}
        {version.binding && version.storageAssetId?.startsWith("external-") && <Button variant="ghost" size="sm" className="h-auto w-full justify-start whitespace-normal text-left" onClick={() => run(() => onUnbindExternal(version.storageAssetId!))}><Unlink />解除这条外部图片链的绑定</Button>}
      </section>}
    </div>
  </details>
}
