import type { GalleryImageGroupDetail, GalleryImageGroupSummary, GalleryVersion } from "./gallery-types"

export type VersionGroup = {
  id: string; label: string; versions: GalleryVersion[]; currentVersionId: string
  sourceImageId: string | null
}

export const galleryVersionGroups = (versions: readonly GalleryVersion[], details: readonly (GalleryImageGroupDetail | GalleryImageGroupSummary)[]): VersionGroup[] => {
  const byId = new Map(versions.map((version) => [version.imageId, version]))
  return details.map((detail) => {
    const members = [detail.currentVersion, ...('historyVersions' in detail ? detail.historyVersions : [])]
    const memberIds = new Set(members.map((version) => version.imageId))
    const byMemberId = new Map(members.map((version) => [version.imageId, version]))
    let root = detail.currentVersion
    const visited = new Set<string>()
    while (root.parentImageId && memberIds.has(root.parentImageId) && !visited.has(root.imageId)) {
      visited.add(root.imageId)
      root = byMemberId.get(root.parentImageId)!
    }
    return { id: detail.groupId, label: detail.groupType === "primary" ? "造型主图"
      : byId.get(detail.currentVersionId)?.derivationTitle ?? (detail.purpose === "turnaround" ? "三视图" : detail.purpose === "supplementary" ? "补充产物" : detail.purpose),
      versions: members.map((member) => ({ ...member, ...byId.get(member.imageId), reviewStatus: member.reviewStatus, sourceImageId: member.sourceImageId })),
      currentVersionId: detail.currentVersionId,
      sourceImageId: detail.groupType === "primary" ? null : root.sourceImageId ?? root.parentImageId }
  })
}

export function GalleryProductGrid({ groups, organized, thumbnailUrl, onPick }: {
  groups: readonly VersionGroup[]; organized: boolean; thumbnailUrl: (imageId: string) => string
  onPick: (imageId: string) => void
}) {
  const cards = (members: readonly VersionGroup[]) => <div className="gallery-product-grid grid items-start gap-4">
    {members.map((group) => <button key={group.id} data-product-id={group.id} type="button" onClick={() => onPick(group.currentVersionId)}
      className="min-w-0 overflow-hidden rounded-lg border bg-card text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={`查看${group.label}`}>
      <img src={thumbnailUrl(group.currentVersionId)} alt={group.label} className="aspect-[3/4] w-full object-contain" />
      <span className="block px-2 pt-2 text-sm font-medium">{group.label}</span>
      <span className="block break-all px-2 pb-2 text-[10px] text-muted-foreground">{group.sourceImageId ? "由造型主图制作" : "本造型主图"}</span>
    </button>)}
  </div>
  if (!organized) return <div className="p-4">{cards(groups)}</div>
  const sources = new Map<string, VersionGroup[]>()
  for (const group of groups) sources.set(group.sourceImageId ?? "primary", [...(sources.get(group.sourceImageId ?? "primary") ?? []), group])
  return <div className="space-y-3 p-4">{[...sources].map(([source, members]) => <details key={source} open className="rounded-lg border p-3">
    <summary className="cursor-pointer break-all text-xs font-medium">{source === "primary" ? "造型主图" : "同一来源的补充图片"} · {members.length} 项</summary>
    <div className="mt-3">{cards(members)}</div>
  </details>)}</div>
}
