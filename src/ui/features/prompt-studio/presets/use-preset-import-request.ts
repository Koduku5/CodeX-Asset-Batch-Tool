import * as React from "react"

import type { FileSelectionRequest } from "@/lib/app-types"

type PresetImportRequestOptions = {
  active: boolean
  importArtifacts: (files: FileList | readonly File[], mode: "preset" | "branch") => Promise<void>
  onHandled?: (requestId: number) => void
  request: FileSelectionRequest | null
  setPresetsOpen: React.Dispatch<React.SetStateAction<boolean>>
}

export function usePresetImportRequest({
  active,
  importArtifacts,
  onHandled,
  request,
  setPresetsOpen,
}: PresetImportRequestOptions) {
  const handledRequestRef = React.useRef(0)
  const mountedRef = React.useRef(false)

  React.useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  React.useEffect(() => {
    if (!active || !request || handledRequestRef.current === request.id) return
    handledRequestRef.current = request.id
    setPresetsOpen(true)
    void importArtifacts(request.files, "preset").then(
      () => { if (mountedRef.current) onHandled?.(request.id) },
      () => { if (mountedRef.current) onHandled?.(request.id) },
    )
  }, [active, importArtifacts, onHandled, request, setPresetsOpen])
}
