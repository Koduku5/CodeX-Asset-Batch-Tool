import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { seasonLabel, seasonProjectBusy, type MultiSeasonGroup, type SeasonDialogState } from './multi-season-types'
import type { ProjectCard } from './workbench-types'
import type { Dispatch, SetStateAction, RefObject } from 'react'
import { SeasonMigrationPreview } from '@/features/series/season-migration-preview'

const titles = { convert: '设为多季项目', add: '添加季', rename: '重命名多季项目', renumber: '修改季号', delete: '删除多季项目' }
export function MultiSeasonProjectDialogs({ dialog, setDialog, dialogTrigger, groups, projects, busy, submitted, error, submit }: {
  dialog: SeasonDialogState | null; setDialog: Dispatch<SetStateAction<SeasonDialogState | null>>
  dialogTrigger: RefObject<HTMLElement | null>
  groups: MultiSeasonGroup[]; projects: ProjectCard[]; busy: boolean; submitted: boolean; error: string; submit: () => Promise<void>
}) {
  const d = dialog
  const members = new Set(groups.flatMap((group) => group.seasons.map((season) => season.projectId)))
  const candidates = projects.filter((project) => !members.has(project.projectId))
  const change = (patch: Partial<SeasonDialogState>) => setDialog((current) => current ? { ...current, ...patch } : current)
  const isSeason = d && ['convert', 'add', 'renumber'].includes(d.kind)
  const invalidNumber = !d || !Number.isInteger(Number(d.seasonNumber)) || Number(d.seasonNumber) < 1 || Number(d.seasonNumber) > 10000
  const numberConflict = d?.group?.seasons.some((season) => season.seasonNumber === Number(d.seasonNumber)
    && !(d.kind === 'renumber' && season.projectId === d.projectId))
  const deleteBusy = d?.kind === 'delete' && d.group?.seasons.some((season) => {
    const project = projects.find((p) => p.projectId === season.projectId)
    return project ? seasonProjectBusy(project) : !submitted
  })
  const selectedUnavailable = d?.kind === 'add' && d.mode === 'existing' && (!d.projectId
    || !candidates.some((project) => project.projectId === d.projectId && !seasonProjectBusy(project)))
  const disabled = busy || Boolean(!submitted && (isSeason && (invalidNumber || numberConflict) || selectedUnavailable))
    || Boolean(d?.kind === 'convert' && (!d.migrationPlan || d.migrationPlan.seasonNumber !== Number(d.seasonNumber)))
    || Boolean(deleteBusy) || Boolean(d?.kind === 'rename' && !d.name.trim())
  return <Dialog open={Boolean(d)} onOpenChange={(open) => { if (!open && !busy) setDialog(null) }}>
    <DialogContent className="studio-control-theme studio-workspace-theme studio-modal-surface dark" onCloseAutoFocus={(event) => {
      event.preventDefault()
      const trigger = dialogTrigger.current
      if (trigger?.isConnected && !trigger.matches(':disabled')) trigger.focus()
      else document.querySelector<HTMLElement>('[role="treeitem"][aria-selected="true"], .command-logo')?.focus()
    }} onInteractOutside={(event) => { if (busy) event.preventDefault() }} onEscapeKeyDown={(event) => { if (busy) event.preventDefault() }}>
      {d && <>
        <DialogHeader><DialogTitle>{titles[d.kind]}</DialogTitle><DialogDescription>
          {d.kind === 'convert' ? `将“${d.name}”设为多季项目，现有内容归入下方指定的季。资产编号和图片文件名将补上季号，已有成品和主图选择保留，已确认资产及当前主图自动登记供后续季复用。`
            : d.kind === 'add' ? `为“${d.group?.name}”添加一季。可创建空白季，也可将已有普通项目的全部内容作为一季并入。`
            : d.kind === 'delete' ? `将删除“${d.group?.name}”及以下 ${d.group?.seasons.length} 季的剧本、输出、队列和专属系列资产库。此操作不能通过图库回收站恢复。`
            : d.kind === 'renumber' ? '季号用于组织项目。已有跨季封板记录的季不能修改季号。' : '修改顶层项目名称，各季文件和工作内容保持原位。'}
        </DialogDescription></DialogHeader>
        {d.kind === 'delete' && <ul className="max-h-60 overflow-y-auto rounded-lg border p-3 text-sm">
          {d.group?.seasons.map((season) => <li key={season.projectId}>{seasonLabel(season)} · {season.name}</li>)}
          {!d.group?.seasons.length && <li>此项目没有季，将删除专属系列资产库。</li>}
        </ul>}
        {d.kind === 'rename' && <div className="space-y-2"><Label htmlFor="multi-project-name">项目名称</Label>
          <Input id="multi-project-name" value={d.name} maxLength={80} disabled={busy} onChange={(event) => change({ name: event.target.value })} /></div>}
        {d.kind === 'add' && <>
          <div className="space-y-2"><Label htmlFor="season-mode">添加方式</Label>
            <Select value={d.mode} disabled={busy || submitted} onValueChange={(mode: 'new' | 'existing') => {
              setDialog((current) => current && current.mode !== mode ? { ...current, mode, projectId: null } : current)
            }}>
              <SelectTrigger id="season-mode"><SelectValue /></SelectTrigger><SelectContent className="studio-control-theme studio-workspace-theme dark">
                <SelectItem value="new">新建空白季</SelectItem><SelectItem value="existing">并入已有项目</SelectItem>
              </SelectContent></Select></div>
          {d.mode === 'existing' && <div className="space-y-2"><Label htmlFor="season-source">普通项目</Label>
            <Select value={d.projectId ?? ''} disabled={busy || submitted} onValueChange={(projectId) => { if (projectId) change({ projectId }) }}>
              <SelectTrigger id="season-source"><SelectValue placeholder="选择要并入的项目" /></SelectTrigger><SelectContent className="studio-control-theme studio-workspace-theme dark">
                {candidates.map((project) => <SelectItem key={project.projectId} value={project.projectId} disabled={seasonProjectBusy(project)}>
                  {project.displayName}{seasonProjectBusy(project) ? '（当前不可修改）' : ''}</SelectItem>)}
              </SelectContent></Select>
            {!candidates.length && <p className="text-sm text-muted-foreground">没有可并入的普通项目。</p>}
          </div>}
        </>}
        {isSeason && <div className="space-y-2"><Label htmlFor="multi-season-number">{d.kind === 'convert' ? '当前内容属于第几季' : '季号'}</Label>
          <Input id="multi-season-number" type="number" min={1} max={10000} value={d.seasonNumber}
            disabled={busy || submitted} aria-invalid={invalidNumber || Boolean(numberConflict)} aria-describedby="season-number-help"
            onChange={(event) => change({ seasonNumber: event.target.value })} />
          <p id="season-number-help" className="text-xs text-muted-foreground">{numberConflict ? '该季号已存在，请使用其他季号。' : '填写 1–10000 之间的整数。'}</p>
        </div>}
        {deleteBusy && <p role="status" className="text-sm text-muted-foreground">部分季正在运行或状态不可用，目前不能删除整个项目。</p>}
        {d.kind === 'convert' && d.projectId && <SeasonMigrationPreview projectId={d.projectId}
          seasonNumber={Number(d.seasonNumber)} disabled={busy || submitted}
          onPlan={(migrationPlan) => change({ migrationPlan })} />}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {submitted && error && <p className="text-xs text-muted-foreground">可重试继续本次操作。若要修改填写内容，请关闭后重新打开。</p>}
        <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setDialog(null)}>取消</Button>
          <Button variant={d.kind === 'delete' ? 'destructive' : 'default'} disabled={disabled} onClick={() => void submit()}>
            {busy ? '正在处理…' : submitted && error ? '重试' : d.kind === 'delete' ? '确认删除整个项目' : d.kind === 'convert' ? '按计划转换' : '确认'}
          </Button></DialogFooter>
      </>}
    </DialogContent>
  </Dialog>
}
export function MultiSeasonOverview({ group, projects, add, navigate }: {
  group: MultiSeasonGroup; projects: ProjectCard[]; add: (group: MultiSeasonGroup) => void; navigate: (projectId: string) => void
}) {
  return <main className="command-main season-overview"><div className="mx-auto w-full max-w-3xl space-y-6 py-8">
    <div><p className="command-kicker">多季项目 · {group.seasons.length} 季</p><h1 className="mt-2 text-2xl font-semibold">{group.name}</h1>
      <p className="mt-2 text-sm text-muted-foreground">选择一季，进入监听、Prompt Studio 或图库。</p></div>
    {group.deleting && <p role="alert" className="text-sm text-destructive">项目删除尚未完成。选中此项目后，可从左栏底部重试删除剩余季。</p>}
    <div className="grid gap-3 sm:grid-cols-2">{group.seasons.map((season) => {
      const project = projects.find((item) => item.projectId === season.projectId)
      return <Button key={season.projectId} variant="outline" className="h-auto min-h-24 justify-start whitespace-normal p-5 text-left"
        disabled={group.deleting || project?.availability !== 'available'} onClick={() => navigate(season.projectId)}>
        <span><strong className="block text-base">{seasonLabel(season)}</strong><span className="mt-1 block text-xs text-muted-foreground">
          {String(project?.statusSummary.currentTaskLabel ?? '打开本季工作区')}</span></span>
      </Button>
    })}</div>
    <Button disabled={group.deleting} onClick={() => add(group)}>＋ 添加季</Button>
  </div></main>
}
