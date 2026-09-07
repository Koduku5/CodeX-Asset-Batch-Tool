import type { GalleryStyle } from './gallery-style-types'

export function GalleryStyleProvenance({ style }: { style?: GalleryStyle | null }) {
  if (!style?.creationSource) return null
  const source = style.creationSource
  return <div className="space-y-1 break-words text-xs text-muted-foreground">
    <p>创作来源：{source.seasonNumber ? `第 ${source.seasonNumber} 季` : source.projectId}</p>
    <p>{style.firstFormalBinding ? `首次正式编号：${style.firstFormalBinding.assetId}` : '自由造型 · 尚未绑定正式编号'}</p>
    {style.sourceReference && <p>创作参考：{style.sourceReference.projectId} · 图片 {style.sourceReference.imageId.slice(-8)}</p>}
    {style.currentImageSource && <p>当前图片接自：{style.currentImageSource.projectId} · 图片 {style.currentImageSource.imageId.slice(-8)}</p>}
  </div>
}
