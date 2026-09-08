import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { SectionHeading } from "@/components/ui/feature-primitives"
import type { RouteModule } from "@/features/prompt-studio/presets/prompt-preset-model"
import { RouteScopeCascadeSelector } from "@/features/prompt-studio/routes/route-scope-cascade-selector"

export function RouteModuleSettings({ commitModule, module }: {
  commitModule: (next: RouteModule) => void
  module: RouteModule
}) {
  return (
    <Card className="command-panel gap-2 rounded-[13px] py-3 shadow-none">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 px-3 pb-0"><SectionHeading title="分支基本信息" /><RouteScopeCascadeSelector value={module.scope} onChange={(scope) => commitModule({ ...module, scope })} /></CardHeader>
      <CardContent className="prompt-support-surface prompt-route-settings grid gap-2 px-3 lg:grid-cols-12">
        <div className="grid items-center gap-2 lg:col-span-4 lg:grid-cols-[auto_minmax(0,1fr)]"><Label className="text-xs">分支名称</Label><Input aria-label="分支名称" value={module.displayName} onChange={(event) => commitModule({ ...module, displayName: event.target.value })} /></div>
        <div className="grid items-center gap-2 lg:col-span-8 lg:grid-cols-[auto_minmax(0,1fr)]"><Label className="text-xs">命中条件</Label><Input aria-label="分支使用条件" value={module.classifier.definition} onChange={(event) => commitModule({ ...module, classifier: { ...module.classifier, definition: event.target.value } })} placeholder="制作说明满足什么条件时使用这个分支" /></div>
        <details className="rounded-lg border border-[var(--command-line)] bg-[var(--command-panel-soft)] px-3 py-2 lg:col-span-12"><summary className="cursor-pointer text-xs font-medium">高级判断设置</summary><div className="mt-3 grid gap-3 sm:grid-cols-2"><div className="space-y-2"><Label>同类分支组</Label><Input aria-label="同类分支组" value={module.family} onChange={(event) => commitModule({ ...module, family: event.target.value })} /><p className="text-[11px] text-muted-foreground">只用于告诉系统哪些分支在争夺同一个主要位置。</p></div><div className="space-y-2"><Label>多个分支都合适时</Label><Select value={module.classifier.selectionPolicy} onValueChange={(value) => commitModule({ ...module, classifier: { ...module.classifier, selectionPolicy: value } })}><SelectTrigger aria-label="多个分支都合适时"><SelectValue /></SelectTrigger><SelectContent className="prompt-paper-menu"><SelectItem value="single-dominant">只选最主要分支</SelectItem><SelectItem value="stack-allowed">允许多个共同生效</SelectItem></SelectContent></Select></div><div className="space-y-2 sm:col-span-2"><Label>同时符合时如何选择</Label><Textarea aria-label="同时符合时如何选择" rows={3} value={module.classifier.tieBreak} onChange={(event) => commitModule({ ...module, classifier: { ...module.classifier, tieBreak: event.target.value } })} /></div><label className="flex items-center justify-between gap-3 rounded-lg border p-3 text-xs sm:col-span-2"><span><span className="block font-medium">没有明确命中时不使用</span><span className="mt-0.5 block text-muted-foreground">防止 Agent 为了凑答案强行选择分支。</span></span><Switch checked={module.classifier.noDefault} onCheckedChange={(checked) => commitModule({ ...module, classifier: { ...module.classifier, noDefault: checked } })} /></label></div></details>
      </CardContent>
    </Card>
  )
}
