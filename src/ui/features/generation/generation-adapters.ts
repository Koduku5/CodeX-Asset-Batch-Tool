import { BatchControlAdapter } from "@/services/batch-control-adapter.mjs"
import { CatalogResolverAdapter } from "@/services/catalog-adapter.mjs"
import { ImagegenHandoffAdapter } from "@/services/imagegen-handoff-adapter.mjs"
import { ProjectControlAdapter } from "@/services/project-control-adapter.mjs"

export const generationBatchAdapter = new BatchControlAdapter()
export const generationCatalogAdapter = new CatalogResolverAdapter()
export const generationImagegenAdapter = new ImagegenHandoffAdapter()
export const generationProjectAdapter = new ProjectControlAdapter()
