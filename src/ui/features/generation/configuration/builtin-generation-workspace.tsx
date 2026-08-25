import { Boxes, ImagePlus, Pause, Play, Sparkles, Trash2 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { SectionHeading } from "@/components/ui/feature-primitives"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { REFERENCE_MODES, SHEETS } from "@/lib/asset-catalog"
import type { JsonRecord } from "@/lib/app-types"
import { cn } from "@/lib/utils"
import { generationBatchAdapter } from "@/features/generation/generation-adapters"
import { GenerationProgress } from "@/features/generation/progress/generation-progress"
import type { GenerationStudioController } from "@/features/generation/use-generation-studio"

export function BuiltinGenerationWorkspace({ activeTask, projectId, studio }: {
  activeTask: JsonRecord | null
  projectId: string | null
  studio: GenerationStudioController
}) {
  const { actions, busy, commandState, configuration, references, setCustomFieldsBySheet, toggleSheet } = studio
  const { state } = configuration
  return <>
    <GenerationProgress
      task={activeTask}
      runStatus={studio.runStatus}
      stopping={actions.runBusy}
      onStop={() => void actions.pauseTask()}
    />
    {configuration.unavailable && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/35 bg-destructive/5 px-4 py-3 text-sm">
      <span>已保存的批次配置或自定义字段暂时无法读取。为避免用默认值覆盖现有数据，保存与队列操作已暂停。</span>
      <Button variant="outline" size="sm" onClick={configuration.retryLoad}>重试读取</Button>
    </div>}
    {references.unavailable && <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/35 bg-destructive/5 px-4 py-3 text-sm">
      <span>参考图库暂时无法读取。为避免用空列表覆盖原有选择，保存与队列操作已暂停。</span>
      <Button variant="outline" size="sm" onClick={() => void references.retry()}>重试读取</Button>
    </div>}
    <section>
      <SectionHeading title="本次生成类别" description="勾选是否生成；点击类别名称切换该类参考图。" />
      <div className="mt-3 flex flex-wrap gap-2">{SHEETS.map((sheet) => <div key={sheet} className={cn("flex items-center rounded-lg border bg-background transition-colors", state.activeSheet === sheet && "border-primary/55 bg-primary/7 ring-2 ring-primary/10")}>
        <Checkbox className="ml-3" checked={state.enabledSheets.includes(sheet)} onCheckedChange={(checked) => toggleSheet(sheet, checked === true)} aria-label={`${state.enabledSheets.includes(sheet) ? "取消" : "启用"}${sheet}出图`} />
        <button type="button" onClick={() => configuration.setActiveSheet(sheet)} className="px-2.5 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{sheet}</button>
      </div>)}</div>
    </section>

    <Card>
      <CardHeader className="pb-3"><div className="flex flex-wrap items-center justify-between gap-3">
        <div><CardTitle className="text-sm">参考图 · {state.activeSheet}</CardTitle><p className="mt-1 text-xs text-muted-foreground">每个资产类别独立保存自己的参考图。</p></div>
        <div className="flex items-center gap-2"><Label className="whitespace-nowrap">参考图方式</Label><Select value={state.referenceModeBySheet[state.activeSheet]} onValueChange={references.changeReferenceMode}><SelectTrigger className="w-40" aria-label="参考图方式"><SelectValue /></SelectTrigger><SelectContent>{REFERENCE_MODES.map((item) => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}</SelectContent></Select><Badge variant="secondary">{references.selectedReferenceIds.length} 张已选</Badge></div>
      </div></CardHeader>
      <CardContent className="space-y-4">
        <input ref={references.uploadRef} type="file" accept="image/png,image/jpeg,image/webp,image/bmp" multiple className="sr-only" aria-label={`上传${state.activeSheet}参考图`} onChange={(event) => void references.uploadReferences(event.currentTarget.files ?? [])} />
        <div className="grid min-w-0 gap-3 lg:grid-cols-[15rem_minmax(0,1fr)]">
          <div className="space-y-2"><div className="max-h-72 space-y-1 overflow-y-auto rounded-lg border bg-muted/10 p-1.5">
            {references.visibleReferences.map((entry) => {
              const selected = references.selectedReferenceIds.includes(entry.referenceId)
              return <div key={entry.referenceId} className={cn("flex items-center gap-1 rounded-md border border-transparent px-1.5 py-1", references.activePreviewReference?.referenceId === entry.referenceId && "border-border bg-background")}>
                <Checkbox checked={selected} onCheckedChange={(checked) => references.toggleReferenceSelection(entry.referenceId, checked === true)} aria-label={`${selected ? "取消选择" : "选择"}${entry.sourceName}`} />
                <button type="button" onClick={() => configuration.setPreviewReferenceId(entry.referenceId)} className="min-w-0 flex-1 truncate px-1 py-1 text-left text-[11px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{entry.sourceName}</button>
                <Button variant="ghost" size="icon-sm" onClick={() => void references.removeReference(entry.referenceId)} aria-label={`删除 ${entry.sourceName}`}><Trash2 /></Button>
              </div>
            })}
            {!references.visibleReferences.length && <p className="px-2 py-8 text-center text-[11px] text-muted-foreground">{references.styleLabel} · {state.activeSheet} 暂无文件</p>}
          </div></div>
          <button type="button" onClick={() => references.uploadRef.current?.click()} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void references.uploadReferences(event.dataTransfer.files) }} disabled={busy || !projectId} className="group relative grid min-h-64 place-items-center overflow-hidden rounded-xl border border-dashed bg-muted/20 text-muted-foreground transition-colors hover:border-primary/55 hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-55">
            {references.activePreviewReference && projectId ? <img src={generationBatchAdapter.referenceContentUrl({ projectId, referenceId: references.activePreviewReference.referenceId })} alt={references.activePreviewReference.sourceName} className="max-h-80 size-full object-contain" /> : <div className="px-6 text-center text-xs"><ImagePlus className="mx-auto mb-2 size-6" />点击可多选图片，或一次拖入多张参考图</div>}
            {references.activePreviewReference && <span className="pointer-events-none absolute right-2 bottom-2 rounded-md bg-background/90 px-2 py-1 text-[10px] opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">点击多选，或拖入多张新参考图</span>}
          </button>
        </div>
        {state.referenceModeBySheet[state.activeSheet] === "custom" && <div className="grid gap-3 rounded-xl border border-primary/25 bg-primary/5 p-3 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor={`custom-input-images-${state.activeSheet}`}>Input images</Label><Textarea id={`custom-input-images-${state.activeSheet}`} rows={4} value={state.customFieldsBySheet[state.activeSheet]?.inputImages ?? ""} onChange={(event) => setCustomFieldsBySheet((current) => ({ ...current, [state.activeSheet]: { ...current[state.activeSheet], inputImages: event.target.value } }))} placeholder={references.selectedReferenceIds.length ? references.selectedReferenceIds.map((_, index) => `图像 ${index + 1}：`).join("\n") : "先添加参考图，再说明每张图片的用途"} /></div>
          <div className="space-y-2"><Label htmlFor={`custom-primary-request-${state.activeSheet}`}>Primary request</Label><Textarea id={`custom-primary-request-${state.activeSheet}`} rows={4} value={state.customFieldsBySheet[state.activeSheet]?.primaryRequest ?? ""} onChange={(event) => setCustomFieldsBySheet((current) => ({ ...current, [state.activeSheet]: { ...current[state.activeSheet], primaryRequest: event.target.value } }))} placeholder="说明 ImageGen 应如何使用这些参考图" /></div>
        </div>}
      </CardContent>
    </Card>

    <div className="sticky bottom-0 -mx-5 flex flex-wrap items-center justify-end gap-2 border-t bg-background px-5 py-4">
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
          <Button variant="outline" disabled={commandState.discardQueueDisabled}><Trash2 />取消当前队列</Button>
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
          <Button variant="outline" disabled={commandState.reclassifyDisabled}><Boxes />重新判断并从头重建</Button>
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
  </>
}
