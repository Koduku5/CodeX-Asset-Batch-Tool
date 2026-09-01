import { Button } from "@/components/ui/button"

type WorkbenchImportFocusProps = {
  externalAssetWorkbookEntryEnabled: boolean
  projectAvailable: boolean
  onExternalWorkbook: () => void
  onPreset: () => void
  onImage: () => void
}

export function WorkbenchImportFocus({
  externalAssetWorkbookEntryEnabled,
  projectAvailable,
  onExternalWorkbook,
  onPreset,
  onImage,
}: WorkbenchImportFocusProps) {
  return (
    <nav className="command-import-focus-group" aria-label="快速导入">
      <span className="command-import-focus-line">
        <span className="command-import-focus-lead">导入</span>
        <Button type="button" variant="ghost" className="command-import-focus-target" disabled={!externalAssetWorkbookEntryEnabled} onClick={onExternalWorkbook}>外部资产表</Button>
      </span>
      <span className="command-import-focus-line">
        <Button type="button" variant="ghost" className="command-import-focus-target" onClick={onPreset}>预设</Button>
        <Button type="button" variant="ghost" className="command-import-focus-target" disabled={!projectAvailable} onClick={onImage}>图片</Button>
      </span>
    </nav>
  )
}
