import * as React from "react"
import { Download, Pencil, Plus, Trash2, Upload } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { templateDraftRecords } from "@/features/prompt-studio/templates/template-drafts.mjs"
import {
  type RoutePreset,
} from "@/features/prompt-studio/presets/prompt-preset-model"

export type RoutePresetsPanelStudio = {
  activePreset: RoutePreset | null
  activePresetId: string
  importArtifacts: (files: FileList | readonly File[], mode: "preset" | "branch") => Promise<void>
  presetImportRef: React.RefObject<HTMLInputElement | null>
  presets: RoutePreset[]
  setActivePresetId: React.Dispatch<React.SetStateAction<string>>
  setDeletePresetId: React.Dispatch<React.SetStateAction<string | null>>
  setExportOpen: React.Dispatch<React.SetStateAction<boolean>>
  setExportValue: React.Dispatch<React.SetStateAction<string>>
  setNewPresetOpen: React.Dispatch<React.SetStateAction<boolean>>
  setNewPresetValue: React.Dispatch<React.SetStateAction<string>>
  setRenameOpen: React.Dispatch<React.SetStateAction<boolean>>
  setRenameValue: React.Dispatch<React.SetStateAction<string>>
}

export function RoutePresetsPanel({ studio }: { studio: RoutePresetsPanelStudio }) {
  const {
    activePreset, activePresetId, importArtifacts, presetImportRef, presets,
    setActivePresetId, setDeletePresetId, setExportOpen, setExportValue, setNewPresetOpen,
    setNewPresetValue, setRenameOpen, setRenameValue,
  } = studio

  return (
    <aside aria-label="整套预设边栏" className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[20px] border shadow-panel">
      <div className="flex items-center justify-between gap-2 border-b p-3">
        <h2 className="text-sm font-semibold">整套预设</h2>
        <Badge variant="muted">{presets.length}</Badge>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
          {presets.map((preset) => {
            const active = preset.id === activePresetId
            return (
              <div key={preset.id} data-active={active} className={cn("prompt-route-preset-card group relative min-w-0 rounded-[16px] border bg-card p-3 text-left transition-colors", active && "border-primary/55 bg-primary/5 ring-2 ring-primary/10")}>
                <button type="button" className="absolute inset-0 z-0 rounded-[16px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2" onClick={() => setActivePresetId(preset.id)} aria-label={`使用预设 ${preset.name}`} aria-pressed={active} />
                <div className="pointer-events-none relative z-[1] flex items-start justify-between gap-3"><div className="min-w-0"><p className="break-words text-sm font-semibold">{preset.name}</p><p className="mt-1 text-[11px] text-muted-foreground">{preset.modules.length} 个分支 · {Object.keys(templateDraftRecords(preset.templates)).length} 套基础字段 · {preset.source}</p></div>{active && <Badge variant="success">使用中</Badge>}</div>
                <div className="relative z-[2] mt-3 flex justify-end gap-1 opacity-70 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  <Button variant="ghost" size="icon-sm" onClick={(event) => { event.stopPropagation(); setActivePresetId(preset.id); setRenameValue(preset.name); setRenameOpen(true) }} aria-label={`重命名 ${preset.name}`}><Pencil /></Button>
                  <Button variant="ghost" size="icon-sm" onClick={(event) => { event.stopPropagation(); setDeletePresetId(preset.id) }} disabled={presets.length <= 1} aria-label={`删除 ${preset.name}`}><Trash2 /></Button>
                </div>
              </div>
            )
          })}
      </div>
      <div className="space-y-2 border-t p-3">
        <input ref={presetImportRef} type="file" accept=".json" multiple className="sr-only" aria-label="导入预设文件" onChange={(event) => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; if (files.length) void importArtifacts(files, "preset") }} />
        <Button size="sm" className="w-full" onClick={() => { setNewPresetValue(""); setNewPresetOpen(true) }}><Plus />新建预设</Button>
        <Button variant="outline" size="sm" className="w-full" onClick={() => presetImportRef.current?.click()}><Upload />导入预设（可多选）</Button>
        <Button variant="outline" size="sm" className="w-full" onClick={() => { if (activePreset) { setExportValue(activePreset.name); setExportOpen(true) } }} disabled={!activePreset}><Download />导出当前预设</Button>
      </div>
    </aside>
  )
}
