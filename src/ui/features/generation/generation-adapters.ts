import { BatchControlAdapter } from "@/services/batch-control-adapter.mjs"
import { BuiltinGenerationRunAdapter } from "@/services/builtin-generation-run-adapter.mjs"
import { CatalogResolverAdapter } from "@/services/catalog-adapter.mjs"
import { ProjectControlAdapter } from "@/services/project-control-adapter.mjs"

export const generationBatchAdapter = new BatchControlAdapter()
export const generationRunAdapter = new BuiltinGenerationRunAdapter()
export const generationCatalogAdapter = new CatalogResolverAdapter()
export const generationProjectAdapter = new ProjectControlAdapter()
