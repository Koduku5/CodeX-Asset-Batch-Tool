import * as React from 'react'
import { multiSeasonRequest } from '@/services/multi-season-projects-adapter'
import type { WorkbenchDestination } from './workbench-command-center-types'
import type { ProjectCard, ToastState } from './workbench-types'
import { seasonProjectBusy, type MultiSeasonGroup, type SeasonDialogKind, type SeasonDialogState, type SeasonNode } from './multi-season-types'

export function useMultiSeasonProjects({ activeProjectId, projects, projectBusy, refreshProjects, selectProject, openDestination, notify }: {
  activeProjectId: string | null; projects: ProjectCard[]; projectBusy: boolean
  refreshProjects: (quiet?: boolean) => Promise<void>
  selectProject: (projectId: string) => Promise<boolean>
  openDestination: (destination: WorkbenchDestination) => void
  notify: (message: string, tone?: ToastState['tone']) => void
}) {
  const [groups, setGroups] = React.useState<MultiSeasonGroup[]>([])
  const [selectedGroupId, setSelectedGroupId] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [dialog, setDialog] = React.useState<SeasonDialogState | null>(null)
  const [dialogError, setDialogError] = React.useState('')
  const [submitted, setSubmitted] = React.useState(false)
  const [pending, setPending] = React.useState<{ projectId: string; destination: WorkbenchDestination; ready: boolean } | null>(null)
  const requestRevision = React.useRef(0)
  const selectionIntent = React.useRef(0)
  const busyRef = React.useRef(false)
  const dialogTrigger = React.useRef<HTMLElement | null>(null)
  const refresh = React.useCallback(async () => {
    const revision = ++requestRevision.current
    try {
      const result = await multiSeasonRequest()
      if (revision !== requestRevision.current) return
      setGroups((current) => JSON.stringify(current) === JSON.stringify(result.groups) ? current : result.groups)
      setError('')
    } catch (cause) {
      if (revision === requestRevision.current) setError(cause instanceof Error ? cause.message : '多季项目读取失败')
    } finally { if (revision === requestRevision.current) setLoading(false) }
  }, [])
  React.useEffect(() => {
    let cancelled = false
    let timer = 0
    const poll = async () => { await refresh(); if (!cancelled) timer = window.setTimeout(poll, document.hidden ? 12000 : 3000) }
    void poll()
    return () => { cancelled = true; requestRevision.current++; window.clearTimeout(timer) }
  }, [refresh])
  React.useEffect(() => {
    if (!loading && !error && selectedGroupId && !groups.some((group) => group.seriesId === selectedGroupId)) setSelectedGroupId(null)
  }, [groups, selectedGroupId, loading, error])
  const activeGroup = groups.find((group) => selectedGroupId ? group.seriesId === selectedGroupId
    : group.seasons.some((season) => season.projectId === activeProjectId)) ?? null
  const activeSeason = !selectedGroupId ? activeGroup?.seasons.find((season) => season.projectId === activeProjectId) : null
  const title = activeGroup ? activeSeason ? `${activeGroup.name} / 第 ${activeSeason.seasonNumber} 季` : activeGroup.name
    : projects.find((project) => project.projectId === activeProjectId)?.displayName ?? ''
  const navigate = React.useCallback(async (projectId: string, destination: WorkbenchDestination = 'monitor') => {
    const intent = ++selectionIntent.current
    if (projectId === activeProjectId && !pending) {
      setSelectedGroupId(null)
      openDestination(destination)
      return true
    }
    setPending({ projectId, destination, ready: false })
    openDestination('monitor')
    try {
      const selected = await selectProject(projectId)
      if (intent !== selectionIntent.current) return false
      if (!selected) { setPending(null); return false }
      setSelectedGroupId(null)
      setPending({ projectId, destination, ready: true })
      return true
    } catch (cause) {
      if (intent !== selectionIntent.current) return false
      setPending(null)
      notify(cause instanceof Error ? cause.message : '切换季失败', 'error')
      return false
    }
  }, [selectProject, openDestination, notify, activeProjectId, pending])
  React.useEffect(() => {
    if (pending?.ready && pending.projectId === activeProjectId) {
      openDestination(pending.destination)
      setPending(null)
    }
  }, [pending, activeProjectId, openDestination])
  const selectGroup = (group: MultiSeasonGroup) => {
    selectionIntent.current++
    setPending(null)
    setSelectedGroupId(group.seriesId)
    openDestination('monitor')
  }
  const openDialog = (kind: SeasonDialogKind, group: MultiSeasonGroup | null = activeGroup, season?: SeasonNode) => {
    dialogTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setDialog({ kind, group, projectId: season?.projectId ?? activeProjectId, name: group?.name ?? title,
      seasonNumber: String(season?.seasonNumber ?? (kind === 'convert' ? 1 : Math.max(0, ...group?.seasons.map((item) => item.seasonNumber) ?? []) + 1)),
      mode: 'new', operationId: kind === 'delete' && group?.deletionOperationId ? group.deletionOperationId : crypto.randomUUID() })
    setDialogError(''); setSubmitted(false)
  }
  const submit = async () => {
    if (!dialog || busyRef.current) return
    busyRef.current = true; setBusy(true); setSubmitted(true); setDialogError('')
    const d = dialog
    try {
      const suffix = d.group ? `/${d.group.seriesId}` : ''
      let result
      if (d.kind === 'convert') result = await multiSeasonRequest('', 'POST', {
        projectId: d.projectId, seasonNumber: Number(d.seasonNumber), operationId: d.operationId,
        expectedPlanHash: d.migrationPlan?.planHash,
      })
      else if (d.kind === 'add') result = await multiSeasonRequest(`${suffix}/seasons`, 'POST', {
        mode: d.mode, projectId: d.mode === 'existing' ? d.projectId : null,
        seasonNumber: Number(d.seasonNumber), operationId: d.operationId,
      })
      else if (d.kind === 'renumber') result = await multiSeasonRequest(`${suffix}/seasons/${d.projectId}`, 'PATCH', { seasonNumber: Number(d.seasonNumber) })
      else if (d.kind === 'rename') result = await multiSeasonRequest(suffix, 'PATCH', { name: d.name.trim() })
      else result = await multiSeasonRequest(suffix, 'DELETE', {
        operationId: d.operationId, expectedProjectIds: d.group!.deletionProjectIds ?? d.group!.seasons.map((season) => season.projectId),
      })
      await refreshProjects(true); await refresh()
      setDialog(null)
      if (d.kind === 'delete') setSelectedGroupId(null)
      if ((d.kind === 'convert' || d.kind === 'add') && result.projectId) await navigate(result.projectId)
      notify(d.kind === 'delete' ? '多季项目已删除' : '项目设置已更新')
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : '操作失败，请重试')
      await refreshProjects(true); await refresh()
    } finally { busyRef.current = false; setBusy(false) }
  }
  const groupBusy = Boolean(activeGroup?.seasons.some((season) => seasonProjectBusy(projects.find((project) => project.projectId === season.projectId))))
  return { groups, selectedGroupId, activeGroup, activeSeason, title, loading, error, busy, pending,
    dialog, setDialog, dialogTrigger, dialogError, submitted, submit, refresh, navigate, selectGroup,
    convert: () => openDialog('convert', null), add: (group: MultiSeasonGroup) => openDialog('add', group),
    rename: (group?: MultiSeasonGroup) => openDialog('rename', group), remove: (group?: MultiSeasonGroup) => openDialog('delete', group),
    renumber: (group: MultiSeasonGroup, season: SeasonNode) => openDialog('renumber', group, season),
    mutationBlocked: loading || Boolean(error) || busy || Boolean(pending),
    // Individual project deletion cancels and drains screenplay work on the server.
    // A stale or busy client snapshot must not prevent reaching that coordinator.
    deleteBlocked: Boolean(selectedGroupId && groupBusy),
  }
}
