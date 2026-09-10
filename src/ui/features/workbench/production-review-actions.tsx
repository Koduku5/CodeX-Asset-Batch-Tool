import * as React from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { EvidenceList } from "./production-workbench-evidence"
import { categories, type ProductionWorkbenchAsset, type ProductionReview, type ReviewCommand, type ReviewMutation } from "./production-workbench-types"

type Action = "assign" | "detach" | "independent" | "merge" | "split" | "delete" | "rename" | "category" | "reuse" | "reference" | "default"
export type ReviewEditorAction = "detach" | "merge" | "split" | "reference" | "independent" | "delete" | "reuse" | "default"
const actionNames: Record<Action, string> = { assign: "归入已有实体", detach: "从当前实体剥离", independent: "保持独立", merge: "合并重复造型", split: "拆分误合并", delete: "不纳入本季", rename: "修改资产名称", category: "修改类别", reuse: "重新选择复用造型", reference: "选择新造型的参考", default: "修正基础形态" }
const selectClass = "min-h-10 w-full min-w-0 rounded-lg border bg-background px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-ring"

export function QueuePairRelationDialog({ assets, busy, mutationError, mutate, onClose, onEditAsset }: {
  assets: [ProductionWorkbenchAsset, ProductionWorkbenchAsset]; busy: boolean; mutationError: string; mutate: ReviewMutation; onClose: () => void; onEditAsset?: (asset: ProductionWorkbenchAsset) => void
}) {
  const [action, setAction] = React.useState<"assign" | "merge">("assign")
  const [targetKey, setTargetKey] = React.useState(assets[1].key)
  const [keepKey, setKeepKey] = React.useState(assets[0].key)
  const [pending, setPending] = React.useState(false)
  const target = assets.find((asset) => asset.key === targetKey)!
  const source = assets.find((asset) => asset.key !== targetKey)!
  const kept = assets.find((asset) => asset.key === keepKey)!
  const compatible = assets[0].category === assets[1].category && assets.every((asset) => asset.draftAssetId)
  const unresolved = action === "assign" && target.identity?.decision === "pending"
  const disabled = busy || pending || !compatible || unresolved
  const submit = async () => {
    if (disabled) return
    setPending(true)
    const command = action === "assign" ? { type: "assign_entity", draftAssetId: source.draftAssetId, targetDraftAssetId: target.draftAssetId }
      : { type: "merge_duplicate", draftAssetIds: assets.map((asset) => asset.draftAssetId!), keepDraftAssetId: kept.draftAssetId }
    try { if (await mutate(command)) onClose() } finally { setPending(false) }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !busy && !pending) onClose() }}><DialogContent className="studio-control-theme studio-workspace-theme dark max-w-2xl">
    <DialogTitle>修正所选两项的关系</DialogTitle><DialogDescription>仅处理下方选中的两项。保存后可通过工作台撤销。</DialogDescription>
    <div className="grid gap-3 sm:grid-cols-2">{assets.map((asset) => <div key={asset.key} className="min-w-0 space-y-1 rounded-xl border bg-muted/20 p-3"><strong className="block break-words">{asset.assetName}</strong><p className="text-xs text-muted-foreground">主体：{asset.entityName}{asset.isReuse ? " · 复用" : ""}</p></div>)}</div>
    <label className="space-y-2 text-sm">关系操作<select aria-label="所选关系操作" className={selectClass} value={action} disabled={busy || pending} onChange={(event) => setAction(event.target.value as "assign" | "merge")}><option value="assign">归到同一实体，保留不同造型</option><option value="merge">合并为同一造型</option></select></label>
    {action === "assign" ? <div className="space-y-3"><label className="space-y-2 text-sm">归到哪一方<select aria-label="归入方向" className={selectClass} value={targetKey} disabled={busy || pending} onChange={(event) => setTargetKey(event.target.value)}>{assets.map((asset) => <option key={asset.key} value={asset.key}>归入 {asset.assetName} 所属实体</option>)}</select></label><p className="rounded-lg border p-3 text-sm leading-6"><strong>{source.assetName}</strong> → <strong>{target.assetName}</strong> 所属实体。两种造型及各自制作说明保留。</p></div>
      : <div className="space-y-3"><label className="space-y-2 text-sm">保留哪项名称与制作说明<select aria-label="合并保留项" className={selectClass} value={keepKey} disabled={busy || pending} onChange={(event) => setKeepKey(event.target.value)}>{assets.map((asset) => <option key={asset.key} value={asset.key}>{asset.assetName}</option>)}</select></label><p className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border p-3 text-sm leading-6">{kept.productionNotes || "这项尚未生成制作说明。"}</p><p className="text-xs text-muted-foreground">合并两项的原文和出场依据，沿用所选项已有说明。</p></div>}
    {assets.some((asset) => asset.isReuse) && <p className="text-xs text-muted-foreground">只修正本季引用关系，不改写来源资产的名称、制作说明或历史图片。</p>}
    {!compatible && <p role="status" className="text-sm text-destructive">只能处理两个同类别的本季可编辑条目。</p>}
    {unresolved && <p role="status" className="text-sm text-destructive">目标实体尚未确认，请先核对其身份或选择另一方向。</p>}
    {mutationError && <p role="alert" className="text-sm text-destructive">{mutationError}</p>}
    {onEditAsset && <div className="space-y-2 border-t pt-3"><p className="text-xs text-muted-foreground">也可以单独处理其中一项</p><div className="flex flex-wrap gap-2">{assets.map((asset) => <Button key={asset.key} type="button" variant="outline" className="h-auto whitespace-normal text-left" disabled={busy || pending} onClick={() => onEditAsset(asset)}>处理 {asset.assetName}</Button>)}</div></div>}
    <div className="flex justify-end gap-2"><Button variant="outline" disabled={busy || pending} onClick={onClose}>取消</Button><Button disabled={disabled} onClick={() => void submit()}>{busy || pending ? "正在保存…" : "保存关系"}</Button></div>
  </DialogContent></Dialog>
}

export function ReviewActionDialog({ asset, assets, review, initialIds, initialAction, selectable = false, busy, mutationError, mutate, onClose }: {
  asset: ProductionWorkbenchAsset; assets: ProductionWorkbenchAsset[]; review: ProductionReview; initialIds: string[]; initialAction?: ReviewEditorAction
  selectable?: boolean; busy: boolean; mutationError: string; mutate: ReviewMutation; onClose: () => void
}) {
  const [action, setAction] = React.useState<Action>(initialAction ?? (selectable ? "independent" : "merge"))
  const [target, setTarget] = React.useState("")
  const [visualId, setVisualId] = React.useState("")
  const defaultForms = assets.filter(item => item.draftAssetId && !item.isReuse && item.identity?.decision === "new"
    && item.entityId === asset.entityId)
  const [defaultId, setDefaultId] = React.useState(defaultForms.find(item => item.defaultAssessment?.status === "default")?.draftAssetId ?? "")
  const [chosen, setChosen] = React.useState<string[]>(() => [...new Set([asset.draftAssetId!, ...initialIds])])
  const [keep, setKeep] = React.useState(asset.draftAssetId!)
  const [name, setName] = React.useState(asset.assetName)
  const [category, setCategory] = React.useState(asset.category)
  const [identityCandidateId, setIdentityCandidateId] = React.useState(asset.identity?.identityCandidateId ?? asset.candidateIds?.[0] ?? "")
  const [error, setError] = React.useState("")
  const [groups, setGroups] = React.useState([{ key: "1", assetName: asset.assetName, category: asset.category }, { key: "2", assetName: "", category: asset.category }])
  const [assignments, setAssignments] = React.useState<Record<string, string>>(() => Object.fromEntries((asset.candidateIds ?? []).map((id) => [id, "1"])))
  const rows = assets.filter((item) => item.draftAssetId && (!initialAction || initialIds.includes(item.draftAssetId)))
  const targets = review.entityTargets.filter((entity) => entity.category === asset.category
    && (action !== "reference" || entity.entityId === asset.identity?.entityId))
  const referenceEntities = review.entityTargets.filter((item) => item.entityId === asset.identity?.entityId && item.visuals.length > 0)
  const savedReference = referenceEntities.flatMap((item) => item.visuals).find((item) => item.visualId === asset.referenceVisualId
    && (!asset.referenceVisualVersion || item.visualVersion === asset.referenceVisualVersion))
  const entity = targets.find((item) => item.key === target)
  const visual = entity?.visuals.find((item) => `${item.visualId}:${item.visualVersion}` === visualId)
  const selectedRows = rows.filter((item) => chosen.includes(item.draftAssetId!))
  const isReadOnlyEdit = asset.isReuse && ["rename", "category", "split", "reference", "default"].includes(action)
  const availableActions: ReviewEditorAction[] = ["independent", "detach", "delete"]
  if (!asset.isReuse && (asset.candidateIds?.length ?? 0) > 1) availableActions.push("split")
  if (review.entityTargets.some((entity) => entity.category === asset.category && entity.entityId && entity.visuals.length)) availableActions.push("reuse")
  if (!asset.isReuse && asset.identity?.entityId && referenceEntities.length) availableActions.push("reference")
  if (!asset.isReuse && asset.identity?.decision === "new") availableActions.push("default")
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setError("")
    if (busy || isReadOnlyEdit) return
    const id = asset.draftAssetId!
    let command: ReviewCommand
    if (action === "assign") {
      const localTarget = entity?.draftAssetIds.find((value) => value !== id)
      if (!entity || (!entity.entityId && !localTarget)) { setError("请选择要归入的另一个实体。"); return }
      command = { type: "assign_entity", draftAssetId: id, ...(entity.entityId ? { entityId: entity.entityId } : { targetDraftAssetId: localTarget }) }
    } else if (action === "detach") command = { type: "detach_entity", draftAssetId: id }
    else if (action === "delete") command = { type: "delete", draftAssetId: id }
    else if (action === "rename") {
      if (!name.trim()) { setError("请输入资产名称。"); return }
      command = { type: "rename", draftAssetId: id, assetName: name.trim() }
    } else if (action === "category") command = { type: "change_category", draftAssetId: id, category }
    else if (action === "independent") command = { type: "keep_independent", draftAssetIds: [id] }
    else if (action === "default") command = { type: "set_default_form", identityCandidateId: asset.identity?.identityCandidateId,
      draftAssetId: defaultId || null }
    else if (action === "merge") {
      if (selectedRows.length < 2) { setError("请至少选择两个条目。"); return }
      if (action === "merge" && !chosen.includes(keep)) { setError("请选择要保留名称与说明的造型。"); return }
      command = { type: "merge_duplicate", draftAssetIds: chosen, keepDraftAssetId: keep }
    } else if (action === "split") {
      if (!asset.candidates?.length || asset.candidates.length !== asset.candidateIds?.length) { setError("候选资料尚不完整，请刷新后再拆分。"); return }
      const pieces = groups.map((group) => ({ assetName: group.assetName.trim(), category: group.category,
        candidateIds: asset.candidates!.filter((candidate) => assignments[candidate.candidateId] === group.key).map((candidate) => candidate.candidateId) }))
      if (pieces.some((group) => !group.assetName || !group.candidateIds.length)) { setError("每组都需要名称和至少一个候选；请将出场资料分配完整。"); return }
      command = { type: "split", draftAssetId: id, assets: pieces }
    } else {
      if (!entity || !visual) { setError("请选择对应实体下的造型。"); return }
      if (action === "reference") command = { type: "set_reference", draftAssetId: id, visualId: visual.visualId, visualVersion: visual.visualVersion }
      else {
        if (!entity.entityId || !identityCandidateId) { setError("请选择身份依据和已登记的来源实体。"); return }
        command = { type: "set_identity", draftAssetId: id, identity: { identityCandidateId, entityId: entity.entityId,
          visualId: visual.visualId, visualVersion: visual.visualVersion, decision: "reuse" } }
      }
    }
    if (await mutate(command)) onClose()
  }
  return <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose() }}>
    <DialogContent className="studio-control-theme studio-workspace-theme dark max-w-2xl" onEscapeKeyDown={(event) => { if (busy) event.preventDefault() }}>
      <DialogTitle>{selectable ? `修正关系 · ${asset.assetName}` : action === "merge" ? "合并为同一造型" : `${actionNames[action]} · ${asset.assetName}`}</DialogTitle>
      <DialogDescription>保存后立即更新本季审核清单，可撤销上一次操作。</DialogDescription>
      <form onSubmit={(event) => void submit(event)}><fieldset className="space-y-5" disabled={busy}>
        {selectable && <label className="block space-y-2 text-sm">处理此项<select aria-label="单项处理操作" className={selectClass} value={action} onChange={(event) => { setAction(event.target.value as ReviewEditorAction); setError(""); setTarget(""); setVisualId("") }}>{availableActions.map((value) => <option key={value} value={value}>{value === "delete" ? "删除此项" : actionNames[value]}</option>)}</select></label>}
        {isReadOnlyEdit && <p role="status" className="rounded-lg border p-3 text-sm text-muted-foreground">这项使用来源造型的资料，不能直接改写。若匹配错误，请先“从当前实体剥离”或“重新选择复用造型”。</p>}
        {action === "default" && !isReadOnlyEdit && <div className="space-y-3">
          <label className="block space-y-2 text-sm">日常／基础默认形态<select aria-label="日常／基础默认形态" className={selectClass} value={defaultId} onChange={event => setDefaultId(event.target.value)}>
            <option value="">暂未确定</option>{defaultForms.map(item => <option key={item.draftAssetId!} value={item.draftAssetId!}>{item.assetName}</option>)}
          </select></label>
          <p className="text-sm text-muted-foreground">{asset.defaultAssessment?.reason ?? "当前尚未确认基础形态。"}</p>
          <p className="text-xs text-muted-foreground">选择本季新造型的基础形态，锁定后供后续季核对；来源季已有选择保持不变。无法确定时可暂留未定。</p>
        </div>}
        {action === "reference" && !isReadOnlyEdit && <div className="space-y-2 rounded-lg border p-3 text-sm">
          <p>{asset.referenceUnresolved ? "尚未确认参考：请明确选择来源造型。" : savedReference ? `当前制作参考：${savedReference.assetName}${asset.identity?.referenceVisualId ? "（手动选择）" : "（默认参考）"}` : "这项尚未关联可用的历史参考。"}</p>
          {!referenceEntities.length && <p className="text-muted-foreground">只有已确认归属的历史实体才能选择其参考造型。请先核对实体归属。</p>}
          {asset.identity?.referenceVisualId && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={async () => { if (await mutate({ type: "set_reference", draftAssetId: asset.draftAssetId, visualId: "", visualVersion: 0 })) onClose() }}>恢复默认参考</Button>}
          <p className="text-xs text-muted-foreground">默认参考必须是该实体唯一的默认造型；没有唯一默认时会继续等待确认。</p>
        </div>}
        {["assign", "reuse", "reference"].includes(action) && !isReadOnlyEdit && <div className="space-y-3">
          <p className="text-sm text-muted-foreground">{action === "assign" ? "归入同一实体后，各自造型仍单独保留。" : action === "reuse" ? "只改变本季引用，来源资产的名称、造型和制作说明保持只读。" : "参考只用于制作当前新造型，不会把来源图片当作目标成品。"}</p>
          <label className="block space-y-2 text-sm">{action === "reference" ? "参考所属实体" : "目标实体"}<select className={selectClass} value={target} disabled={busy} onChange={(event) => { setTarget(event.target.value); setVisualId("") }}><option value="">请选择实体</option>{targets.filter((item) => action === "assign" || item.visuals.length).map((item) => <option key={item.key} value={item.key}>{item.entityName} · {item.visuals.length || item.draftAssetIds.length} 种造型</option>)}</select></label>
          {action !== "assign" && entity && <label className="block space-y-2 text-sm">{action === "reference" ? "参考造型" : "复用造型"}<select className={selectClass} value={visualId} disabled={busy} onChange={(event) => setVisualId(event.target.value)}><option value="">请选择造型</option>{entity.visuals.map((item) => <option key={`${item.visualId}:${item.visualVersion}`} value={`${item.visualId}:${item.visualVersion}`}>{item.assetName}{item.isDefault ? " · 默认形态" : ""}</option>)}</select></label>}
          {visual && <div className="space-y-2 rounded-lg border bg-muted/20 p-3 text-sm"><strong>{visual.assetName}</strong><p className="whitespace-pre-wrap leading-6">{visual.scriptSetting || "暂无来源剧本设定。"}</p><details><summary className="cursor-pointer">查看来源制作说明</summary><p className="mt-2 whitespace-pre-wrap leading-6">{visual.productionNotes || "暂无来源制作说明。"}</p></details></div>}
          {action === "reuse" && !asset.identity?.identityCandidateId && <label className="block space-y-2 text-sm">身份判断依据<select className={selectClass} value={identityCandidateId} onChange={(event) => setIdentityCandidateId(event.target.value)}><option value="">请选择候选</option>{asset.candidates?.map((item) => <option key={item.candidateId} value={item.candidateId}>{item.assetName}</option>)}</select></label>}
        </div>}
        {action === "detach" && <p className="rounded-lg border p-3 text-sm leading-6">将“{asset.assetName}”从“{asset.entityName}”剥离为独立条目。保留本季出场依据；来源系列及历史图片不会删除。</p>}
        {action === "delete" && <p className="rounded-lg border border-destructive/40 p-3 text-sm leading-6">仅从当前出图队列删除“{asset.assetName}”这一项。其余造型、剧本证据和系列来源历史保留，可通过撤销恢复本次操作。</p>}
        {action === "independent" && <p className="rounded-lg border p-3 text-sm leading-6">将“{asset.assetName}”保留为独立实体。只处理此项，不改变其他选中条目的归属。</p>}
        {action === "rename" && !isReadOnlyEdit && <label className="block space-y-2 text-sm">资产名称<Input value={name} onChange={(event) => setName(event.target.value)} maxLength={200} disabled={busy} /></label>}
        {action === "category" && !isReadOnlyEdit && <label className="block space-y-2 text-sm">资产类别<select className={selectClass} value={category} onChange={(event) => setCategory(event.target.value)} disabled={busy}>{Object.entries(categories).filter(([value]) => value !== "external").map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
        {action === "merge" && <div className="space-y-3"><p className="text-sm text-muted-foreground">仅合并重复的同一种造型。选择保留哪项现有名称与说明，其余证据归入该项。</p>
          {!initialAction && <fieldset className="max-h-52 space-y-2 overflow-y-auto rounded-lg border p-3"><legend className="px-1 text-sm">选择条目</legend>{rows.map((item) => <label key={item.key} className="flex items-start gap-2 rounded-md p-1 text-sm"><input type="checkbox" checked={chosen.includes(item.draftAssetId!)} disabled={busy} onChange={(event) => setChosen((old) => event.target.checked ? [...old, item.draftAssetId!] : old.filter((id) => id !== item.draftAssetId))} /><span>{item.assetName} <span className="text-muted-foreground">{categories[item.category]}{item.isReuse ? " · 复用" : ""}</span></span></label>)}</fieldset>}
          {action === "merge" && <label className="block space-y-2 text-sm">保留哪项名称与制作说明<select className={selectClass} value={chosen.includes(keep) ? keep : ""} onChange={(event) => setKeep(event.target.value)} disabled={busy}><option value="">请选择保留项</option>{selectedRows.map((item) => <option key={item.key} value={item.draftAssetId!}>{item.assetName}</option>)}</select><p className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border p-3 leading-6">{selectedRows.find((item) => item.draftAssetId === keep)?.productionNotes || "该项尚未生成制作说明。"}</p></label>}
        </div>}
        {action === "split" && !isReadOnlyEdit && <div className="space-y-4"><p className="text-sm text-muted-foreground">按实际出场资料分组，每个候选只分配一次。原文和事实随分组保留。</p>
          {groups.map((group, index) => <div key={group.key} className="flex items-center gap-2"><label className="min-w-0 flex-1 text-sm">第 {index + 1} 组名称<Input value={group.assetName} placeholder="输入拆分后的资产名" onChange={(event) => setGroups((old) => old.map((item) => item.key === group.key ? { ...item, assetName: event.target.value } : item))} /></label>{groups.length > 2 && <Button type="button" variant="ghost" size="sm" onClick={() => { setGroups((old) => old.filter((item) => item.key !== group.key)); setAssignments((old) => Object.fromEntries(Object.entries(old).map(([id, key]) => [id, key === group.key ? groups[0].key === group.key ? groups[1].key : groups[0].key : key]))) }}>移除组</Button>}</div>)}
          <Button type="button" variant="outline" size="sm" disabled={busy || groups.length >= (asset.candidates?.length ?? 0)} onClick={() => setGroups((old) => [...old, { key: crypto.randomUUID(), assetName: "", category: asset.category }])}>添加分组</Button>
          {!asset.candidates?.length && <p role="status" className="text-sm text-muted-foreground">暂无完整候选资料，请刷新后重试。</p>}
          {asset.candidates?.map((candidate, index) => <section key={candidate.candidateId} className="space-y-3 rounded-lg border p-3"><div className="flex flex-wrap items-center justify-between gap-2"><strong className="text-sm">候选 {index + 1} · {candidate.assetName}</strong><select aria-label={`候选 ${index + 1} 分组`} className={selectClass} value={assignments[candidate.candidateId] ?? ""} onChange={(event) => setAssignments((old) => ({ ...old, [candidate.candidateId]: event.target.value }))}>{groups.map((group, i) => <option key={group.key} value={group.key}>第 {i + 1} 组 · {group.assetName || "未命名"}</option>)}</select></div><p className="whitespace-pre-wrap text-sm leading-6">{candidate.scriptSetting}</p><details><summary className="cursor-pointer text-sm">核对出场及原文（{candidate.occurrences.length} 次出场）</summary><div className="mt-3 space-y-3"><EvidenceList title="候选出场事实" items={candidate.occurrences} empty="尚无逐次出场记录。" /><EvidenceList title="候选原文" items={candidate.scriptEvidence} empty="尚无已核验原文。" /></div></details></section>)}
        </div>}
        {(error || mutationError) && <p role="alert" className="text-sm text-destructive">{error || mutationError}</p>}
        <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-background pt-4"><Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button><Button type="submit" variant={action === "delete" ? "destructive" : "default"} disabled={busy || isReadOnlyEdit}>{busy ? "正在保存…" : action === "delete" ? "确认删除此项" : "保存修改"}</Button></div>
      </fieldset></form>
    </DialogContent>
  </Dialog>
}
