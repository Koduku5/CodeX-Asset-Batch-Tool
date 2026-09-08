import * as React from "react"
import { Check, ChevronRight, Copy, Download, LoaderCircle, RefreshCw } from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { AnimatedActionButton } from "@/components/ui/animated-action-button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { PromptFieldList } from "@/features/prompt-studio/fields/prompt-field-list"
import { TemplateCustomFieldDialog } from "@/features/prompt-studio/templates/template-custom-field-dialog"
import {
  TemplateCascadeSelector,
  type TemplateCascadeValue,
} from "@/features/prompt-studio/templates/template-cascade-selector"
import { useTemplateStudio } from "@/features/prompt-studio/templates/use-template-studio"
import { makeRouteTrace } from "@/services/catalog-adapter.mjs"
import { SectionHeading } from "@/components/ui/feature-primitives"
import { assetLabel, referenceLabel, styleLabel } from "@/lib/asset-catalog"
import type { Notify } from "@/lib/app-types"

type TemplateStudioProps = {
  notify: Notify
}

export function TemplateStudio({ notify }: TemplateStudioProps) {
  const {
    addCustomField, asset, customFieldCount, draftFields, formalFieldLabels,
    hasSavedDraft, hasUnsavedChanges, isReorderLocked, loading, referenceMode,
    removeCustomField, reorderField, restoreFormal, result, routeReferencesForField, saveDraft, setSelection,
    style, updateField,
  } = useTemplateStudio(notify)
  const [pendingRemoval, setPendingRemoval] = React.useState<{
    index: number
    label: string
    routeNames: string[]
  } | null>(null)
  const [pendingSelection, setPendingSelection] = React.useState<TemplateCascadeValue | null>(null)

  const requestSelectionChange = (next: TemplateCascadeValue) => {
    if (next.asset === asset && next.referenceMode === referenceMode && next.style === style) return true
    if (hasUnsavedChanges) {
      setPendingSelection(next)
      return false
    }
    setSelection(next)
    return true
  }

  const requestFieldRemoval = (index: number) => {
    const label = String(draftFields[index]?.label || "")
    if (!label || formalFieldLabels.has(label)) return
    setPendingRemoval({
      index,
      label,
      routeNames: routeReferencesForField(label).map((route: { displayName?: string; id?: string }) =>
        String(route.displayName || route.id || "未命名路由")),
    })
  }

  return (
    <ScrollArea className="h-full" viewportClassName="[&>div]:!block [&>div]:h-full"><div
      className="flex h-full items-start justify-center px-3 pt-[4.1875rem] pb-3"
    >
      <Card className="command-panel prompt-template-panel mx-auto h-full w-full gap-2 !p-3">
        <CardHeader className="gap-2 px-0 pb-0">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <SectionHeading
              title="基础字段编辑"
              titleClassName="text-lg leading-tight sm:text-xl"
              description={`当前配置：${styleLabel(style)} - ${assetLabel(asset)} - ${referenceLabel(referenceMode)}`}
            />
            <div className="flex shrink-0 items-center gap-2">
              {loading ? <LoaderCircle className="size-4 animate-spin text-primary" /> : <Badge className="text-white" variant={hasUnsavedChanges || hasSavedDraft ? "warning" : "success"}>{hasUnsavedChanges ? "有未保存修改" : hasSavedDraft ? "已保存配置" : "默认配置"}</Badge>}
              <TemplateCustomFieldDialog
                fields={draftFields}
                customFieldCount={customFieldCount}
                disabled={!result || loading}
                onAdd={addCustomField}
              />
            </div>
          </div>
          <TemplateCascadeSelector
            value={{ asset, referenceMode, style }}
            fieldCount={draftFields.length || (referenceMode === "none" ? 11 : 12)}
            customFieldCount={customFieldCount}
            onChange={requestSelectionChange}
          />
        </CardHeader>
        <CardContent className="flex min-h-0 flex-1 flex-col gap-2 px-0">
          <details className="prompt-template-inner group overflow-hidden border border-[var(--command-line)] bg-[var(--command-panel-soft)]">
            <summary className="flex h-9 cursor-pointer list-none items-center gap-2 px-3 text-xs font-medium outline-none hover:bg-accent/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden"><ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />路由轨迹<span className="ml-auto text-[10px] text-muted-foreground">{result ? makeRouteTrace(result).length : 0} 项</span></summary>
            <div className="flex flex-wrap gap-2 border-t px-3 py-2.5">{result ? makeRouteTrace(result).map((item: string) => <Badge key={item} variant="outline" className="font-mono text-[10px]">{item}</Badge>) : <span className="text-xs text-muted-foreground">读取中…</span>}</div>
          </details>
          <PromptFieldList
            idPrefix="template-field"
            fields={draftFields as { label: string; value: string }[]}
            editable
            agentDecisionTags
            className="prompt-template-fields flex min-h-0 flex-1 flex-col"
            containerClassName="prompt-template-inner min-h-0 flex-1 overflow-x-hidden overflow-y-auto border-[var(--command-line)] bg-[var(--command-panel-strong)]"
            onChange={updateField}
            onRemove={requestFieldRemoval}
            isRemovable={(field) => !formalFieldLabels.has(field.label)}
            onReorder={reorderField}
            isReorderLocked={isReorderLocked}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <AnimatedActionButton
              interaction="rotate"
              icon={RefreshCw}
              label="恢复默认配置"
              className="template-action-light"
              onClick={restoreFormal}
              disabled={!result}
            />
            <AnimatedActionButton
              icon={Copy}
              hoverIcon={Check}
              label="复制当前字段"
              className="template-action-light"
              onClick={() => navigator.clipboard.writeText(draftFields.map(({ label, value }) => `${label}: ${value}`).join("\n")).then(() => notify("当前字段已复制")).catch(() => notify("复制失败", "error"))}
              disabled={!draftFields.length}
            />
            <AnimatedActionButton
              icon={Download}
              hoverIcon={Check}
              label="保存当前配置"
              className="template-action-primary"
              onClick={saveDraft}
              disabled={!result || loading}
            />
          </div>
        </CardContent>
      </Card>
      <AlertDialog open={pendingSelection !== null} onOpenChange={(open) => { if (!open) setPendingSelection(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>切换基础提示词配置？</AlertDialogTitle>
            <AlertDialogDescription>
              当前字段有未保存修改。继续切换将放弃这些修改，并立即加载所选配置。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>返回保存</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (pendingSelection) setSelection(pendingSelection)
                setPendingSelection(null)
              }}
            >放弃修改并切换</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={pendingRemoval !== null} onOpenChange={(open) => { if (!open) setPendingRemoval(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pendingRemoval?.routeNames.length ? "暂时不能删除这个字段" : "删除自定义字段？"}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                {pendingRemoval?.routeNames.length ? (
                  <>
                    <p>“{pendingRemoval.label}”仍被 {pendingRemoval.routeNames.length} 条路由引用。请先删除或修改这些路由中的字段操作：</p>
                    <p className="rounded-md bg-muted px-3 py-2 text-foreground">{pendingRemoval.routeNames.join("、")}</p>
                  </>
                ) : (
                  <p>将从当前基础提示词配置移除“{pendingRemoval?.label}”。保存当前配置后，新的批次将使用更新后的字段结构。</p>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {pendingRemoval?.routeNames.length ? (
              <AlertDialogAction onClick={() => setPendingRemoval(null)}>知道了</AlertDialogAction>
            ) : (
              <>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  onClick={() => {
                    if (pendingRemoval) removeCustomField(pendingRemoval.index)
                    setPendingRemoval(null)
                  }}
                >删除字段</AlertDialogAction>
              </>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div></ScrollArea>
  )
}
