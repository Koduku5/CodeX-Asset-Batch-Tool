import { CodexRuntimeConfigAdapter } from "@/services/codex-runtime-config-adapter.mjs"
import { CodexStatusAdapter } from "@/services/codex-status-adapter.mjs"
import { GalleryAdapter } from "@/services/gallery-adapter.mjs"
import { ProjectControlAdapter } from "@/services/project-control-adapter.mjs"
import { ProjectWorkspaceAdapter } from "@/services/project-workspace.mjs"

export const workspaceAdapter = new ProjectWorkspaceAdapter()
export const controlAdapter = new ProjectControlAdapter()
export const codexStatusAdapter = new CodexStatusAdapter()
export const codexRuntimeConfigAdapter = new CodexRuntimeConfigAdapter()
export const galleryAdapter = new GalleryAdapter()
