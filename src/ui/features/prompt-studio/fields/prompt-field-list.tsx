import * as React from "react"
import { Trash2 } from "lucide-react"

import { AnimatedActionButton } from "@/components/ui/animated-action-button"
import { PhysicsDockMotionRow, usePhysicsDockPointer } from "@/components/ui/physics-dock"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import {
  DEFAULT_AGENT_PLACEHOLDER,
  extractAgentPlaceholders,
  removeAgentPlaceholders,
} from "@/features/prompt-studio/fields/agent-placeholder-tags.mjs"
import { AiDecisionPill } from "@/features/prompt-studio/fields/ai-decision-pill"
import { usePromptFieldDrag, type PromptField } from "@/features/prompt-studio/fields/use-prompt-field-drag"

type AgentPlaceholder = {
  marker: string
  start: number
  end: number
  requirement: string
}

type PromptFieldListProps = {
  fields: PromptField[]
  idPrefix: string
  className?: string
  containerClassName?: string
  editable?: boolean
  onChange?: (index: number, value: string) => void
  onRemove?: (index: number) => void
  isRemovable?: (field: PromptField, index: number) => boolean
  onReorder?: (fromIndex: number, toIndex: number) => void
  isReorderLocked?: (field: PromptField, index: number) => boolean
  agentDecisionTags?: boolean
  physicsDockMotion?: boolean
  emptyMessage?: string
}

export function PromptFieldList({
  fields,
  idPrefix,
  className,
  containerClassName,
  editable = false,
  onChange,
  onRemove,
  isRemovable,
  onReorder,
  isReorderLocked,
  agentDecisionTags = false,
  physicsDockMotion = false,
  emptyMessage = "当前没有可展示的提示词字段",
}: PromptFieldListProps) {
  const dragController = usePromptFieldDrag({ editable, fields, isReorderLocked, onReorder })
  const { pointerHandlers, pointerY } = usePhysicsDockPointer(physicsDockMotion)
  const {
    blockDragContextMenu, captureRowClick, dragOverIndex, draggedLabel, reduceMotion,
    registerRow, reorderWithKeyboard, startRowDrag,
  } = dragController

  if (!fields.length) {
    return (
      <div className="rounded-xl border border-dashed px-4 py-8 text-center text-xs text-muted-foreground">
        {emptyMessage}
      </div>
    )
  }

  return (
    <div className={cn("min-w-0", className)}>
      {editable && agentDecisionTags && onChange ? (
        <div className={cn(
          "mb-1 grid min-w-0 grid-cols-[minmax(6.5rem,8rem)_minmax(0,1fr)_7.5rem] items-center gap-2 pl-3 pr-10 text-[10px] font-medium text-muted-foreground sm:grid-cols-[10.5rem_minmax(0,1fr)_7.5rem]",
          onRemove && "grid-cols-[minmax(6.5rem,8rem)_minmax(0,1fr)_7.5rem_2rem] sm:grid-cols-[10.5rem_minmax(0,1fr)_7.5rem_2rem]",
        )}>
          <span className="col-start-3 whitespace-nowrap text-center">AI 判断</span>
        </div>
      ) : null}
      <div className={cn("rounded-xl border bg-background px-3 py-2", containerClassName)} {...pointerHandlers}>
        {fields.map((field, index) => {
          const inputId = `${idPrefix}-${index}`
          const removable = Boolean(editable && onRemove && isRemovable?.(field, index))
          const agentPlaceholders = agentDecisionTags
            ? extractAgentPlaceholders(field.value) as AgentPlaceholder[]
            : []
          const agentDecisionActive = agentPlaceholders.length > 0
          const reorderLocked = Boolean(editable && onReorder && isReorderLocked?.(field, index))
          const reorderable = Boolean(editable && onReorder && !reorderLocked)
          const rowIsDragging = draggedLabel === field.label
          return (
          <div
            key={field.label}
            ref={(row) => registerRow(field.label, row)}
            data-prompt-field-index={index}
            data-prompt-field-removable={removable ? "true" : undefined}
            data-prompt-field-reorderable={reorderable ? "true" : undefined}
            data-prompt-field-reorder-locked={reorderLocked ? "true" : undefined}
            data-prompt-field-dragging={rowIsDragging ? "true" : undefined}
            style={rowIsDragging ? {
              transform: `translate3d(0, var(--prompt-field-drag-y, 0px), 0) scale(${reduceMotion ? 1 : 1.012})`,
              transformOrigin: "center center",
            } : undefined}
            title={reorderLocked ? "固定在顶部，不参与拖动排序" : reorderable ? "按住整行后拖动排序；按 Alt + 上下方向键也可移动" : undefined}
            onPointerDown={reorderable ? (event) => startRowDrag(event, index, field.label) : undefined}
            onClickCapture={reorderable ? captureRowClick : undefined}
            onContextMenu={reorderable ? blockDragContextMenu : undefined}
            onKeyDownCapture={reorderable ? (event) => reorderWithKeyboard(event, index) : undefined}
            className={cn("relative",
              rowIsDragging && dragOverIndex === index && "relative z-20 touch-none select-none cursor-grabbing rounded-lg bg-background/95 shadow-overlay ring-1 ring-primary/30 will-change-transform transition-[box-shadow,background-color,border-radius] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            )}
          >
          <PhysicsDockMotionRow
            pointerY={pointerY}
            enabled={physicsDockMotion && !rowIsDragging}
            className={cn(
              "grid min-w-0 grid-cols-[minmax(6.5rem,8rem)_minmax(0,1fr)] items-center gap-2 py-1 text-xs leading-relaxed sm:grid-cols-[10.5rem_minmax(0,1fr)]",
              editable && agentDecisionTags && "grid-cols-[minmax(6.5rem,8rem)_minmax(0,1fr)_7.5rem] sm:grid-cols-[10.5rem_minmax(0,1fr)_7.5rem]",
              editable && onRemove && !agentDecisionTags && "grid-cols-[minmax(6.5rem,8rem)_minmax(0,1fr)_2rem] sm:grid-cols-[10.5rem_minmax(0,1fr)_2rem]",
              editable && agentDecisionTags && onRemove && "grid-cols-[minmax(6.5rem,8rem)_minmax(0,1fr)_7.5rem_2rem] sm:grid-cols-[10.5rem_minmax(0,1fr)_7.5rem_2rem]",
              editable && "py-0.5",
              physicsDockMotion && "pr-7 hover:z-10 focus-within:z-20",
            )}
          >
            <div className="flex min-w-0 self-stretch items-center">
              <label
                htmlFor={editable ? inputId : undefined}
                className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-1 pr-4 font-semibold text-primary"
              >
                <span className="min-w-0 text-center">{field.label}</span>
                <span aria-hidden="true" className="shrink-0">:</span>
              </label>
            </div>
            {editable ? (
              <Textarea
                id={inputId}
                rows={1}
                value={field.value}
                onChange={(event) => onChange?.(index, event.target.value)}
                className="min-h-7 min-w-0 flex-1 resize-y rounded-sm border-0 bg-transparent px-1 py-1 text-xs leading-relaxed shadow-none focus-visible:bg-accent/25 focus-visible:ring-1"
              />
            ) : (
              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words py-1 text-muted-foreground">
                {field.value || "（空）"}
              </p>
            )}
            {editable && agentDecisionTags && onChange ? (
              <div className="flex self-stretch items-center justify-center">
                <AiDecisionPill
                  checked={agentDecisionActive}
                  fieldLabel={field.label}
                  onCheckedChange={(checked) => {
                    if (checked) {
                      onChange(index, DEFAULT_AGENT_PLACEHOLDER)
                      return
                    }
                    onChange(index, removeAgentPlaceholders(field.value, agentPlaceholders))
                  }}
                />
              </div>
            ) : null}
            {editable && onRemove ? (
              removable ? (
                <AnimatedActionButton
                  iconOnly
                  interaction="shake"
                  icon={Trash2}
                  iconClassName="!text-red-400"
                  label={`删除自定义字段“${field.label}”`}
                  aria-label={`删除自定义字段“${field.label}”`}
                  title={`删除自定义字段“${field.label}”`}
                  onClick={() => onRemove(index)}
                />
              ) : <span aria-hidden="true" className="size-8" />
            ) : null}
          </PhysicsDockMotionRow>
          </div>
          )
        })}
      </div>
    </div>
  )
}
