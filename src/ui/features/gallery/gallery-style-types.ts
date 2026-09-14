import type { GalleryAssetType } from "./gallery-types"
export type GalleryStyleSource = { readonly projectId: string; readonly seasonNumber: number | null; readonly galleryStyleId: string }
export type GalleryImageSource = { readonly projectId: string; readonly galleryStyleId: string; readonly imageId: string; readonly sha256: string }

export type GalleryStyle = {
  readonly galleryStyleId: string
  readonly entityId: string
  readonly name: string
  readonly description: string
  readonly assetType: GalleryAssetType
  readonly assetId: string | null
  readonly imageAssetId?: string
  readonly currentImageId: string | null
  readonly coverImageId?: string | null
  readonly entityStyleCount?: number | null
  readonly images?: readonly { readonly imageId: string }[]
  readonly creationSource?: GalleryStyleSource
  readonly firstFormalBinding?: { readonly projectId: string; readonly seasonNumber: number | null; readonly assetId: string; readonly assetType: GalleryAssetType } | null
  readonly sourceReference?: GalleryImageSource | null
  readonly currentImageSource?: GalleryImageSource | null
  readonly entity: { readonly entityId: string; readonly name: string; readonly defaultStyleId: string | null; readonly defaultReason: string }
}
