import { CatalogResolverAdapter } from "@/services/catalog-adapter.mjs"
import {
  RouteClassifierAdapter,
  RouteModuleAdminAdapter,
} from "@/services/route-module-workbench.mjs"

// Prompt Studio owns these adapter instances. Keeping the composition here
// prevents the feature from reaching through the Workbench implementation.
export const promptCatalogAdapter = new CatalogResolverAdapter()
export const promptRouteAdminAdapter = new RouteModuleAdminAdapter()
export const promptRouteClassifierAdapter = new RouteClassifierAdapter()
