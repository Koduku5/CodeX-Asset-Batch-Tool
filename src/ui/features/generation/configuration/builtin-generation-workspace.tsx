import type { ReactNode } from "react"
import { Boxes, Pause, Play, Sparkles, Trash2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { ReferenceCardArc } from "@/components/ui/reference-card-arc"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { REFERENCE_MODES, SHEETS } from "@/lib/asset-catalog"
import { cn } from "@/lib/utils"
import { generationBatchAdapter } from "@/features/generation/generation-adapters"
import { QuarantinedResultsPanel } from "@/features/generation/quarantine/quarantined-results-panel"
import type { GenerationStudioController } from "@/features/generation/use-generation-studio"

export function BuiltinGenerationWorkspace({ configurationControls, projectId, studio }: {
  configurationControls: ReactNode
  projectId: string | null
  studio: GenerationStudioController
}) {
  const { actions, busy, commandState, configuration, references, setCustomFieldsBySheet, toggleSheet } = studio
  const { state } = configuration
  const referenceArcItems = [
    ...(projectId ? references.visibleReferences.map((entry) => ({
      id: entry.referenceId,
      imageUrl: generationBatchAdapter.referenceContentUrl({ projectId, referenceId: entry.referenceId }),
      label: entry.sourceName,
      selected: references.selectedReferenceIds.includes(entry.referenceId),
    })) : []),
    { id: "__upload-reference__", label: "添加参考图", upload: true },
  ]
  return <>
    {configuration.unavailable && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/35 bg-destructive/5 px-4 py-3 text-sm">
      <span>已保存的批次配置或自定义字段暂时无法读取。为避免用默认值覆盖现有数据，保存与队列操作已暂停。</span>
      <Button variant="outline" size="sm" onClick={configuration.retryLoad}>重试读取</Button>
    </div>}
    {references.unavailable && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/35 bg-destructive/5 px-4 py-3 text-sm">
      <span>参考图库暂时无法读取。为避免用空列表覆盖原有选择，保存与队列操作已暂停。</span>
      <Button variant="outline" size="sm" onClick={() => void references.retry()}>重试读取</Button>
    </div>}
    <div className="generation-builtin-workspace">
      <div className="generation-dock-layout">
        <aside className="min-w-0">{configurationControls}</aside>

        <Card className="generation-reference-card">
          <CardHeader className="pb-3"><div className="flex flex-wrap items-center justify-between gap-3">
            <div><CardTitle className="text-sm">参考图 · {state.activeSheet}</CardTitle><p className="mt-1 text-xs text-muted-foreground">卡片栈始终保留一张空白卡；点击或拖入空白卡继续添加。</p></div>
            <div className="flex items-center gap-2"><Label className="whitespace-nowrap">参考图方式</Label><Select value={state.referenceModeBySheet[state.activeSheet]} onValueChange={references.changeReferenceMode}><SelectTrigger className="w-40" aria-label="参考图方式"><SelectValue /></SelectTrigger><SelectContent>{REFERENCE_MODES.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}</SelectContent></Select><Badge variant="secondary">{references.selectedReferenceIds.length} 张已选</Badge></div>
          </div></CardHeader>
          <CardContent className="generation-reference-content">
            <input ref={references.uploadRef} type="file" accept="image/png,image/jpeg,image/webp,image/bmp" multiple className="sr-only" aria-label={`上传${state.activeSheet}参考图`} onChange={(event) => void references.uploadReferences(event.currentTarget.files ?? [])} />
            <div className="generation-reference-stack-stage">
              <ReferenceCardArc
                items={referenceArcItems}
                onDropFiles={(files) => void references.uploadReferences(files)}
                onRemoveItem={(referenceId) => void references.removeReference(referenceId)}
                onToggleItem={references.toggleReferenceSelection}
                onUpload={() => references.uploadRef.current?.click()}
                uploadDisabled={busy || !projectId}
              />
            </div>
            {state.referenceModeBySheet[state.activeSheet] === "custom" && <div className="generation-custom-reference-fields">
              <div className="space-y-2"><Label htmlFor={`custom-input-images-${state.activeSheet}`}>Input images</Label><Textarea id={`custom-input-images-${state.activeSheet}`} rows={3} value={state.customFieldsBySheet[state.activeSheet]?.inputImages ?? ""} onChange={(event) => setCustomFieldsBySheet((current) => ({ ...current, [state.activeSheet]: { ...current[state.activeSheet], inputImages: event.target.value } }))} placeholder={references.selectedReferenceIds.length ? references.selectedReferenceIds.map((_, index) => `图像 ${index + 1}：`).join("\n") : "先添加参考图，再说明每张图片的用途"} /></div>
              <div className="space-y-2"><Label htmlFor={`custom-primary-request-${state.activeSheet}`}>Primary request</Label><Textarea id={`custom-primary-request-${state.activeSheet}`} rows={3} value={state.customFieldsBySheet[state.activeSheet]?.primaryRequest ?? ""} onChange={(event) => setCustomFieldsBySheet((current) => ({ ...current, [state.activeSheet]: { ...current[state.activeSheet], primaryRequest: event.target.value } }))} placeholder="说明 ImageGen 应如何使用这些参考图" /></div>
            </div>}
          </CardContent>
        </Card>
      </div>

      <Card className="generation-sheet-card generation-sheet-strip">
        <CardContent className="flex min-w-0 items-center gap-4 p-3">
          <div className="w-32 shrink-0"><CardTitle className="text-sm">出图类型</CardTitle><p className="mt-1 text-[10px] text-muted-foreground">勾选生成，点击切换参考图</p></div>
          <div className="generation-sheet-grid">{SHEETS.map((sheet) => <div key={sheet} className={cn("flex min-w-0 items-center rounded-lg border bg-background transition-colors", state.activeSheet === sheet && "border-white/35 bg-white/6 ring-1 ring-white/10")}>
            <Checkbox className="ml-3" checked={state.enabledSheets.includes(sheet)} onCheckedChange={(checked) => toggleSheet(sheet, checked === true)} aria-label={`${state.enabledSheets.includes(sheet) ? "取消" : "启用"}${sheet}出图`} />
            <button type="button" onClick={() => configuration.setActiveSheet(sheet)} className="min-w-0 flex-1 px-2.5 py-2 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{sheet}</button>
          </div>)}</div>
        </CardContent>
      </Card>

      <QuarantinedResultsPanel actions={actions} run={studio.runStatus} />

      <div className="generation-dock-actions">
      {commandState.showCancelPendingRebuild && <Button
        variant="outline"
        disabled={commandState.cancelPendingRebuildDisabled}
        onClick={() => void actions.cancelPendingRebuild()}
      ><Trash2 />取消自动重建</Button>}
      {commandState.showAbandonRecovery && <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button variant="destructive" disabled={commandState.abandonRecoveryDisabled}><Trash2 />放弃悬空结果并重新生成</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃无法安全恢复的悬空结果？</AlertDialogTitle>
            <AlertDialogDescription>
              系统会再次确认正式输出位置没有图片，然后把当前 claim 原子标记为失败并重新入队。任何已有正式图片都不会被删除或覆盖；如果检测到输出冲突，本操作会被安全阻止。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>返回</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => void actions.abandonRecovery()}
            >确认放弃并重新生成</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
      {commandState.showDiscardQueue && <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button variant="outline" disabled={commandState.discardQueueDisabled}><Trash2 />取消队列</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>取消当前队列？</AlertDialogTitle>
            <AlertDialogDescription>
              当前队列将不再被自动复用。等待接管或无主的旧会话会先被回收；已经生成的图片和历史进度会保留。如需继续，必须重新保存并建立队列。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>返回</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => void actions.cancelTask()}
            >确认取消队列</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
      {commandState.showReclassify && <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button variant="outline" disabled={commandState.reclassifyDisabled}><Boxes />{commandState.reclassifyLabel}</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>重新判断并从所选范围第一项开始生成？</AlertDialogTitle>
            <AlertDialogDescription>
              系统会停止旧队列，最多用 1 分钟保存已经生成的图片，然后按当前新配置重新判断 Prompt，并从所选范围第一项重新生成。旧图片会保留在图库历史；只有新图片成功落库后才成为当前版本。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>返回</AlertDialogCancel>
            <AlertDialogAction onClick={() => void actions.reclassifyAndBuildFinalQueue()}>确认重新判断</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
      <Button
        onClick={() => void (commandState.primaryAction === "continue"
          ? actions.continueTask()
          : commandState.primaryAction === "pause"
            ? actions.pauseTask()
          : commandState.primaryAction === "reclassify"
            ? actions.reclassifyAndBuildFinalQueue()
            : actions.saveAndStartTask())}
        disabled={commandState.primaryDisabled}
      >{commandState.primaryAction === "pause"
          ? <Pause />
          : commandState.primaryAction === "continue" ? <Play /> : <Sparkles />}
        {commandState.primaryLabel}
      </Button>
      </div>
    </div>
  </>
}
