import type { GalleryAssetType } from "./gallery-types"

export type GalleryStyle = {
  readonly galleryStyleId: string
  readonly entityId: string
  readonly name: string
  readonly description: string
  readonly assetType: GalleryAssetType
  readonly assetId: string | null
  readonly currentImageId: string | null
  readonly coverImageId?: string | null
  readonly images?: readonly { imageId: string }[]
  readonly entity: { readonly entityId: string; readonly name: string; readonly defaultStyleId: string | null; readonly defaultReason: string }
}

