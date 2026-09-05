import * as React from "react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { record, records, type ReviewCommand } from "./screenplay-pipeline-model"
import type { JsonRecord } from "./workbench-types"

export function AssetIdentityEditor({ asset, assets, seriesChoices, disabled, onCommand }: {
  asset: JsonRecord; assets: JsonRecord[]; seriesChoices: JsonRecord | null; disabled: boolean;
  onCommand: (command: ReviewCommand) => Promise<void>
}) {
  const identity = record(asset.identity)
  const ownCandidate = String((asset.candidateIds as string[])[0])
  const [entity, setEntity] = React.useState(String(identity?.entityId || identity?.identityCandidateId || ownCandidate))
  const [visual, setVisual] = React.useState(String(identity?.visualId || "new"))
  const id = React.useId()
  const historical = records(seriesChoices?.entities).filter((item) => item.category === asset.category)
  const visuals = records(seriesChoices?.visuals).filter((item) => item.entityId === entity)
  const local = [...new Map(assets.filter((item) => item.category === asset.category).map((item) => {
    const key = String(record(item.identity)?.identityCandidateId || (item.candidateIds as string[])[0])
    return [key, { key, name: String(item.assetName) }]
  })).values()]
  React.useEffect(() => {
    setEntity(String(identity?.entityId || identity?.identityCandidateId || ownCandidate))
    setVisual(String(identity?.visualId || "new"))
  }, [identity?.entityId, identity?.identityCandidateId, identity?.visualId, ownCandidate])
  const save = () => {
    const previous = visuals.find((item) => item.visualId === visual)
    const entityId = historical.some((item) => item.entityId === entity) ? entity : ""
    return onCommand({ type: "set_identity", draftAssetId: asset.draftAssetId, identity: {
      identityCandidateId: entityId ? String(identity?.identityCandidateId || ownCandidate) : entity,
      entityId, visualId: previous ? String(previous.visualId) : "",
      visualVersion: previous ? Number(previous.version) : 0,
      decision: previous ? "reuse" : "new",
    } })
  }
  return <details className="rounded-md border border-border p-2 text-xs">
    <summary className="cursor-pointer font-medium">实体与视觉归属：{identity?.decision === "reuse" ? "沿用历史视觉" : identity?.decision === "new" ? "本季新增视觉" : "需要确认"}</summary>
    <div className="mt-3 space-y-3">
      <p className="text-muted-foreground">选择同一个人（或对象），再决定沿用哪套视觉。选择“新增视觉”不会自动新建一个人。</p>
      <Label htmlFor={`${id}-entity`}>属于哪个实体</Label>
      <Select value={entity} disabled={disabled} onValueChange={(value) => { setEntity(value); setVisual("new") }}>
        <SelectTrigger id={`${id}-entity`}><SelectValue /></SelectTrigger>
        <SelectContent>
          {local.map((item) => <SelectItem key={item.key} value={item.key}>本季 · {item.name}</SelectItem>)}
          {historical.map((item) => <SelectItem key={String(item.entityId)} value={String(item.entityId)}>历史 · {String(item.name)}</SelectItem>)}
        </SelectContent>
      </Select>
      <Label htmlFor={`${id}-visual`}>使用哪个视觉</Label>
      <Select value={visual} disabled={disabled} onValueChange={setVisual}>
        <SelectTrigger id={`${id}-visual`}><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="new">新增视觉</SelectItem>
          {visuals.map((item) => <SelectItem key={String(item.visualId)} value={String(item.visualId)}>{String(item.name)} · 版本 {String(item.version)}</SelectItem>)}
        </SelectContent>
      </Select>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => void save()}>确认实体与视觉归属</Button>
    </div>
  </details>
}
