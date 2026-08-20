import * as React from "react"

import { applyModuleOperationsPreview, buildClassificationRequest, normalizeRouteModule, validateRouteModule } from "@/services/route-module-workbench.mjs"
import type { JsonRecord, Notify } from "@/lib/app-types"
import type { RouteModule } from "@/features/prompt-studio/presets/prompt-preset-model"
import {
  promptCatalogAdapter,
  promptRouteClassifierAdapter,
} from "@/features/prompt-studio/prompt-studio-adapters"
import { safeMessage } from "@/lib/error-message"
import { uniqueId } from "@/lib/value-utils"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import { readTemplateDraft } from "@/features/prompt-studio/templates/template-drafts.mjs"
import { normalizeTemplateFieldOrder } from "@/features/prompt-studio/fields/template-field-order.mjs"

type UseRouteClassificationOptions = {
  catalogStatus: JsonRecord | null
  commitModule: (next: RouteModule) => void
  module: RouteModule | null
  modules: RouteModule[]
  notify: Notify
  promptTemplates: unknown
  setBusy: React.Dispatch<React.SetStateAction<boolean>>
  targetFieldsForModule: (module: RouteModule) => string[]
}

export function useRouteClassification({ catalogStatus, commitModule, module, modules, notify, promptTemplates, setBusy, targetFieldsForModule }: UseRouteClassificationOptions) {
  const [testStyle, setTestStyle] = React.useState("cg")
  const [testAsset, setTestAsset] = React.useState("scene")
  const [testReferenceMode, setTestReferenceMode] = React.useState("none")
  const [testAssetId, setTestAssetId] = React.useState("")
  const [testNotes, setTestNotes] = React.useState("")
  const [classificationRequest, setClassificationRequest] = React.useState<JsonRecord | null>(null)
  const [classificationReceipt, setClassificationReceipt] = React.useState<JsonRecord | null>(null)
  const [classificationPreview, setClassificationPreview] = React.useState<JsonRecord | null>(null)
  const [simulatedDecision, setSimulatedDecision] = React.useState("__null__")
  const [classificationMessage, setClassificationMessage] = React.useState("尚未开始判断")
  const classificationGate = React.useRef(createLatestRequestGate())
  const classificationBusyToken = React.useRef<number | null>(null)
  const classificationContext = React.useRef<{ request: JsonRecord; modules: RouteModule[] } | null>(null)

  const availableForScope = React.useMemo(() => modules
    .map(normalizeRouteModule)
    .filter((entry) => entry.scope.styles.includes(testStyle)
      && entry.scope.assets.includes(testAsset)
      && entry.scope.referenceModes.includes(testReferenceMode)
      && validateRouteModule(entry, { allowedTargetFields: targetFieldsForModule(entry) }).valid), [modules, targetFieldsForModule, testAsset, testReferenceMode, testStyle])
  const formalModuleIds = React.useMemo(() => new Set<string>(
    (catalogStatus?.catalogSummary?.conditionModules ?? []).map((entry: RouteModule) => entry.id),
  ), [catalogStatus])

  const invalidateClassification = () => {
    classificationGate.current.invalidate()
    classificationContext.current = null
    if (classificationBusyToken.current !== null) {
      classificationBusyToken.current = null
      setBusy(false)
    }
    setClassificationRequest(null)
    setClassificationReceipt(null)
    setClassificationPreview(null)
    setClassificationMessage("测试条件已变化，请重新开始智能判断")
  }

  const applyClassificationReceipt = async (
    selectedId: string | null,
    {
      source,
      reason = "",
      request = classificationRequest,
      context = classificationContext.current,
      token = null,
    }: {
      source: string
      reason?: string
      request?: JsonRecord | null
      context?: { request: JsonRecord; modules: RouteModule[] } | null
      token?: number | null
    },
  ) => {
    if (!request) {
      setClassificationMessage("请先生成智能判断任务")
      return
    }
    const activeToken = token ?? classificationGate.current.begin()
    const requestedContext = context?.request === request
      ? context
      : { request, modules: modules.map(normalizeRouteModule) }
    const selected = selectedId ? requestedContext.modules.find((entry) => entry.id === selectedId) ?? null : null
    if (selectedId && (!selected || !request.candidates.some((entry: JsonRecord) => entry.id === selectedId))) {
      if (classificationGate.current.isCurrent(activeToken)) setClassificationMessage("回执不在本次候选分支范围内")
      return
    }
    classificationBusyToken.current = activeToken
    setBusy(true)
    try {
      const input = request.input ?? {}
      const base = await promptCatalogAdapter.resolve({
        style: input.style,
        asset: input.asset,
        referenceMode: input.referenceMode,
        referenceCount: input.referenceMode === "visual-consistency" ? 2 : input.referenceMode === "none" ? 0 : 1,
        productionNotes: String(input.productionNotes ?? "").trim(),
      })
      if (!classificationGate.current.isCurrent(activeToken)) return
      const draft = readTemplateDraft(promptTemplates, input.style, input.asset, input.referenceMode)
      const promptFields = draft
        ? normalizeTemplateFieldOrder(base.promptFields, draft.promptFields)
        : base.promptFields
      const operations = selected ? [...(selected.origin?.sharedOperations ?? []), ...selected.operations] : []
      const applied = selected
        ? applyModuleOperationsPreview(promptFields, { ...selected, operations })
        : { fields: promptFields, diff: [], deferred: [] }
      setClassificationReceipt({ selectedId, source, reason })
      setClassificationPreview({ base: { ...base, promptFields }, applied, selected })
      setClassificationMessage(selected ? `命中：${selected.displayName}` : "本次不命中任何分支")
    } catch (error) {
      if (classificationGate.current.isCurrent(activeToken)) setClassificationMessage(safeMessage(error, "无法预演 Agent 判断结果"))
    } finally {
      if (classificationBusyToken.current === activeToken) {
        classificationBusyToken.current = null
        setBusy(false)
      }
    }
  }

  const startClassification = async () => {
    const token = classificationGate.current.begin()
    try {
      const request = buildClassificationRequest({
        style: testStyle,
        asset: testAsset,
        referenceMode: testReferenceMode,
        assetId: testAssetId,
        productionNotes: testNotes,
        candidates: modules,
      })
      const context = { request, modules: modules.map(normalizeRouteModule) }
      classificationContext.current = context
      setClassificationRequest(request)
      setClassificationReceipt(null)
      setClassificationPreview(null)
      setClassificationMessage(`已生成任务：Agent 只能从 ${request.candidates.length} 个候选中返回唯一编号或“不命中”`)
      if (!promptRouteClassifierAdapter.getCapabilities().classify) return
      classificationBusyToken.current = token
      setBusy(true)
      const receipt = await promptRouteClassifierAdapter.classify(request)
      if (!classificationGate.current.isCurrent(token)) return
      await applyClassificationReceipt(receipt.selectedId, {
        source: receipt.source,
        reason: receipt.reason,
        request,
        context,
        token,
      })
    } catch (error) {
      if (classificationGate.current.isCurrent(token)) {
        classificationContext.current = null
        setClassificationMessage(safeMessage(error, "智能判断任务生成失败"))
        setClassificationRequest(null)
        setClassificationReceipt(null)
        setClassificationPreview(null)
      }
    } finally {
      if (classificationBusyToken.current === token) {
        classificationBusyToken.current = null
        setBusy(false)
      }
    }
  }

  const saveClassificationTest = () => {
    if (!module || classificationReceipt?.selectedId !== module.id) {
      notify("只有 Agent 回执明确命中当前编辑分支时，才能保存为这个分支的测试样例", "warning")
      return
    }
    const nextTest = {
      id: uniqueId("case"),
      assetId: testAssetId,
      style: testStyle,
      asset: testAsset,
      productionNotes: testNotes.trim(),
      expectedConditionId: module.id,
    }
    commitModule({ ...module, tests: [...module.tests, nextTest] })
    notify("测试样例已保存到当前分支；导出时会一并携带")
  }

  return {
    applyClassificationReceipt, availableForScope, classificationMessage, classificationPreview,
    classificationReceipt, classificationRequest, formalModuleIds, invalidateClassification,
    saveClassificationTest, setClassificationPreview, setClassificationReceipt,
    setClassificationRequest, setSimulatedDecision, setTestAsset, setTestAssetId, setTestNotes,
    setTestReferenceMode, setTestStyle, simulatedDecision, startClassification, testAsset,
    testAssetId, testNotes, testReferenceMode, testStyle,
  }
}

export type RouteClassificationStudio = ReturnType<typeof useRouteClassification>
