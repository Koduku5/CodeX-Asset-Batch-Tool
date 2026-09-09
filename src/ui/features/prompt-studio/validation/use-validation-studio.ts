import * as React from "react"

import { formatPromptText } from "@/services/catalog-adapter.mjs"
import { assetLabel, styleLabel } from "@/lib/asset-catalog"
import { promptCatalogAdapter } from "@/features/prompt-studio/prompt-studio-adapters"
import type { JsonRecord, Notify } from "@/lib/app-types"
import { safeMessage } from "@/lib/error-message"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import { loadValidationImagePreview } from "@/services/validation-image-preview.mjs"

export function useValidationStudio(notify: Notify) {
  const [style, setStyle] = React.useState("cg")
  const [asset, setAsset] = React.useState("scene")
  const [referenceMode, setReferenceMode] = React.useState("none")
  const [assetId, setAssetId] = React.useState("")
  const [productionNotes, setProductionNotes] = React.useState("")
  const [result, setResult] = React.useState<JsonRecord | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [testImage, setTestImage] = React.useState<{ url: string; name: string } | null>(null)
  const [testStatus, setTestStatus] = React.useState("先完成解析，再点击出图测试")
  const validationGate = React.useRef(createLatestRequestGate())
  const imageGate = React.useRef(createLatestRequestGate())
  React.useEffect(() => () => imageGate.current.invalidate(), [])

  React.useEffect(() => () => {
    if (testImage?.url) URL.revokeObjectURL(testImage.url)
  }, [testImage?.url])

  React.useEffect(() => {
    validationGate.current.invalidate()
    imageGate.current.invalidate()
    setResult(null)
    setTestImage(null)
    setLoading(false)
    setTestStatus("测试条件已变化，请重新解析")
  }, [asset, assetId, productionNotes, referenceMode, style])

  const validateOne = async () => {
    if (!productionNotes.trim()) {
      notify("请先填写这个资产的完整制作说明", "warning")
      return
    }
    const token = validationGate.current.begin()
    imageGate.current.invalidate()
    const requested = { style, asset, referenceMode, productionNotes }
    setLoading(true)
    setTestImage(null)
    setTestStatus("正在解析最终 Prompt…")
    try {
      const resolved = await promptCatalogAdapter.resolve({
        style: requested.style,
        asset: requested.asset,
        referenceMode: requested.referenceMode,
        referenceCount: requested.referenceMode === "visual-consistency" ? 2 : requested.referenceMode === "none" ? 0 : 1,
        productionNotes: requested.productionNotes,
      })
      if (!validationGate.current.isCurrent(token)) return
      setResult(resolved)
      setTestStatus("解析完成，可以点击出图测试")
      notify("单项解析校验完成")
    } catch (error) {
      if (!validationGate.current.isCurrent(token)) return
      setResult(null)
      setTestStatus("解析失败，修正条件后重新校验")
      notify(safeMessage(error, "单项解析失败"), "error")
    } finally {
      if (validationGate.current.isCurrent(token)) setLoading(false)
    }
  }

  const prepareImageTest = async () => {
    if (!result) return
    try {
      const handoff = [
        "请使用 Codex 内置 image_gen 生成 1 张单项测试图；这是 Prompt Studio 的只读测试，不要改动批量队列。",
        `制作风格：${styleLabel(style)}`,
        `资产类型：${assetLabel(asset)}`,
        `资产：${assetId || "未命名测试项"}`,
        "最终 Prompt：",
        formatPromptText(result),
      ].join("\n")
      await navigator.clipboard.writeText(handoff)
      setTestStatus("最终 Prompt 已复制；交给 Codex 内置 ImageGen 后，将生成图片拖回右侧窗口")
      notify("单项出图测试 Prompt 已复制")
    } catch {
      setTestStatus("无法访问剪贴板，请先复制最终 Prompt 再交给 Codex 内置 ImageGen")
      notify("出图测试 Prompt 复制失败", "error")
    }
  }

  const receiveTestImage = async (file: File) => {
    const token = imageGate.current.begin()
    if (!file.type.startsWith("image/")) {
      notify("图片返回窗口只接受图片文件", "warning")
      return
    }
    try {
      const preview = await loadValidationImagePreview(file) as { url: string; name: string }
      if (!imageGate.current.isCurrent(token)) { URL.revokeObjectURL(preview.url); return }
      setTestImage(preview)
      setTestStatus(`已收到测试图：${file.name}`)
    } catch (error) {
      if (!imageGate.current.isCurrent(token)) return
      setTestStatus("图片读取失败，已有预览保持不变")
      notify(safeMessage(error, "图片读取失败"), "error")
    }
  }

  return {
    asset,
    assetId,
    loading,
    prepareImageTest,
    productionNotes,
    receiveTestImage,
    referenceMode,
    result,
    setAsset,
    setAssetId,
    setProductionNotes,
    setReferenceMode,
    setStyle,
    style,
    testImage,
    testStatus,
    validateOne,
  }
}
