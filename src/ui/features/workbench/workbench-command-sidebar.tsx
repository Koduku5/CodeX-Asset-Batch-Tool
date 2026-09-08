import * as React from "react"
import { CircleDot, FolderKanban, Layers, Pencil, Plus, Trash2, ChevronRight, FolderOpen, FileOutput, MoreHorizontal, Cloud, CloudUpload } from "lucide-react"
import * as m from "motion/react-m"
import { Button } from "@/components/ui/button"
import { AnimatedActionButton } from "@/components/ui/animated-action-button"
import { SidebarProjectAction } from "./sidebar-project-action"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { preloadPromptStudioDrawer } from "@/features/prompt-studio/prompt-studio-loader"
import type { WorkbenchDestination } from "./workbench-command-center-types"
import { projectSelectionBlock } from "./project-selection-coordinator.mjs"
import type { ProjectCard } from "./workbench-types"
import { seasonLabel, seasonProjectBusy, type MultiSeasonNavigation } from "./multi-season-types"
import { cn } from "@/lib/utils"

function ProjectActions({ label, children }: { label: string; children: React.ReactNode }) {
  return <Dialog><DialogTrigger asChild><button type="button" className="season-expand" aria-label={label + "管理"} title={label + "管理"}>
    <MoreHorizontal className="size-4" /></button></DialogTrigger>
    <DialogContent className="max-w-sm"><DialogHeader><DialogTitle>{label}</DialogTitle>
      <DialogDescription>管理此项目，操作前可核对具体范围。</DialogDescription></DialogHeader>
      <div className="grid gap-2">{children}</div>
    </DialogContent></Dialog>
}

function ProjectDrawer({ open, children }: { open: boolean; children: React.ReactNode }) {
  return <div className="season-drawer" data-open={open} inert={!open} aria-hidden={!open}>
    <div className="season-drawer-inner">{children}</div>
  </div>
}

const DESTINATIONS: { id: WorkbenchDestination; label: string }[] = [
  { id: "monitor", label: "监听" }, { id: "prompt", label: "Prompt Studio" },
  { id: "trash", label: "回收站" },
]
const transition = { duration: .3, ease: [.22, 1, .36, 1] as const }

export function WorkbenchCommandSidebar({
  activeProjectId, deleteDisabled, destination, destinationButtonRefs, fileInputRef,
  onCreate, onDelete, onImportScreenplay, onDirectory, onRename, projects, projectsLoading,
  renameDisabled, navigate, multi,
}: {
  activeProjectId: string | null; deleteDisabled: boolean
  destination: WorkbenchDestination
  destinationButtonRefs: React.RefObject<Map<WorkbenchDestination, HTMLButtonElement>>
  fileInputRef: React.RefObject<HTMLInputElement | null>
  onCreate: () => void; onDelete: (projectId: string) => void; onRename: (projectId: string) => void
  onImportScreenplay: (file: File) => void
  onDirectory: (projectId: string, kind: "project" | "output") => void
  projects: ProjectCard[]; projectsLoading: boolean; renameDisabled: boolean
  navigate: (projectId: string, destination?: WorkbenchDestination) => void
  multi: MultiSeasonNavigation
}) {
  const [expanded, setExpanded] = React.useState(true)
  const [openNodes, setOpenNodes] = React.useState<Set<string>>(() => new Set(activeProjectId ? [activeProjectId] : []))
  const manualLayout = React.useRef(false)
  const treeRef = React.useRef<HTMLElement | null>(null)
  const scrollToSelection = React.useRef<string | null>(null)
  React.useEffect(() => {
    const compact = window.matchMedia("(max-width: 1050px)")
    const apply = () => { if (!manualLayout.current) setExpanded(!compact.matches) }
    apply()
    const change = () => { manualLayout.current = false; apply() }
    compact.addEventListener("change", change)
    return () => compact.removeEventListener("change", change)
  }, [])
  const activeSeriesId = multi.groups.find((group) => group.seasons.some((season) => season.projectId === activeProjectId))?.seriesId
  const activeSeason = multi.groups.flatMap((group) => group.seasons).find((season) => season.projectId === activeProjectId)
  React.useEffect(() => {
    scrollToSelection.current = multi.selectedGroupId ?? activeProjectId
    setOpenNodes((current) => new Set([...current, ...[activeProjectId, activeSeriesId, multi.selectedGroupId].filter((id): id is string => Boolean(id))]))
  }, [activeProjectId, activeSeriesId, multi.selectedGroupId])
  React.useEffect(() => {
    const target = [...treeRef.current?.querySelectorAll<HTMLElement>('[data-node]') ?? []]
      .find((node) => node.dataset.node === scrollToSelection.current)
    if (target) { target.scrollIntoView({ block: 'nearest' }); scrollToSelection.current = null }
  }, [openNodes, expanded])
  const toggle = (id: string) => setOpenNodes((current) => {
    const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next
  })
  const openNode = (id: string) => setOpenNodes((current) => new Set([...current, id]))
  const keys = (event: React.KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement
    if (target.getAttribute("role") !== "treeitem") return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter((item) => !item.closest('[inert]'))
    const index = items.indexOf(target)
    const next = event.key === "ArrowDown" ? items[index + 1] : event.key === "ArrowUp" ? items[index - 1]
      : event.key === "Home" ? items[0] : event.key === "End" ? items.at(-1) : null
    if (next) { event.preventDefault(); next.focus() }
    const node = target.dataset.node
    if (event.key === "ArrowRight" && node) {
      event.preventDefault()
      if (!openNodes.has(node)) openNode(node); else items[index + 1]?.focus()
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault()
      if (node && openNodes.has(node)) toggle(node)
      else items.find((item) => item.dataset.node === target.dataset.parent)?.focus()
    }
  }
  const destinations = (projectId: string, label: string, level: number) => (
    <div className="season-destinations" role="group" aria-label={label + "工作区与文件夹"}>
      {!multi.selectedGroupId && activeProjectId === projectId && DESTINATIONS.some((item) => item.id === destination) && <span className="command-project-indicator" aria-hidden="true"
        style={{ transform: `translateY(${Math.max(0, DESTINATIONS.findIndex((item) => item.id === destination)) * 35}px)` }} />}
      {DESTINATIONS.map((item) => <button key={item.id} type="button" role="treeitem" aria-level={level}
        data-parent={projectId} aria-selected={!multi.selectedGroupId && activeProjectId === projectId && destination === item.id}
        aria-current={!multi.selectedGroupId && activeProjectId === projectId && destination === item.id ? "page" : undefined}
        ref={(node) => {
          if (activeProjectId !== projectId) return
          if (node) destinationButtonRefs.current.set(item.id, node)
          else destinationButtonRefs.current.delete(item.id)
        }}
        className="command-project-child"
        onPointerEnter={item.id === "prompt" ? preloadPromptStudioDrawer : undefined}
        onFocus={item.id === "prompt" ? preloadPromptStudioDrawer : undefined}
        onClick={() => navigate(projectId, item.id)}>{item.label}</button>)}
      <button type="button" role="treeitem" aria-level={level} data-parent={projectId}
        className="command-project-child command-project-directory" onClick={() => onDirectory(projectId, "project")}>
        项目文件夹<FolderOpen className="size-3.5" /></button>
      <button type="button" role="treeitem" aria-level={level} data-parent={projectId}
        className="command-project-child" onClick={() => onDirectory(projectId, "output")}>
        输出文件夹<FileOutput className="size-3.5" /></button>
    </div>
  )
  const members = new Set(multi.groups.flatMap((group) => group.seasons.map((season) => season.projectId)))
  const ordinary = projects.filter((project) => !members.has(project.projectId))
  return <m.aside className="command-sidebar" aria-label="项目空间" data-expanded={expanded} initial={false}
    animate={{ width: expanded ? 260 : 64, paddingLeft: expanded ? 14 : 10, paddingRight: expanded ? 14 : 10 }} transition={transition}>
    <div className="command-sidebar-header">
      <button type="button" onClick={() => { manualLayout.current = true; setExpanded((value) => !value) }}
        aria-label={expanded ? "收起项目栏" : "展开项目栏"} aria-expanded={expanded} className="command-logo"><CircleDot className="size-5" /></button>
      {expanded && <div className="command-sidebar-brand min-w-0 overflow-hidden whitespace-nowrap"><p className="command-kicker">Asset production</p><h1 className="text-base font-semibold">KA Batch</h1></div>}
    </div>
    <div className="command-project-actions mb-3 shrink-0">
      <SidebarProjectAction label="重命名当前项目" icon={Pencil} expanded={expanded}
        disabled={!activeProjectId || renameDisabled || multi.busy}
        onClick={() => { if (multi.activeGroup) multi.rename(multi.activeGroup); else if (activeProjectId) onRename(activeProjectId) }} />
      <AnimatedActionButton destructive icon={Trash2} interaction="shake"
        label={activeSeason ? `删除第 ${activeSeason.seasonNumber} 季` : "删除当前项目"}
        title={activeSeason ? `仅删除当前第 ${activeSeason.seasonNumber} 季` : "删除当前项目"}
        iconOnly={!expanded} disabled={!activeProjectId || deleteDisabled || multi.busy}
        onClick={() => { if (activeProjectId) onDelete(activeProjectId) }} className="command-sidebar-action is-destructive" />
    </div>
    <nav ref={treeRef} className="command-project-list" role="tree" aria-label="项目列表" onKeyDown={keys}>
      {(projectsLoading || multi.loading) && !projects.length && <p role="status" className="p-2 text-xs">正在读取项目…</p>}
      {multi.error && expanded && <p role="alert" className="p-2 text-xs text-destructive">{multi.error}</p>}
      {ordinary.map((project) => {
        const blocked = projectSelectionBlock(project)
        const selected = !multi.selectedGroupId && project.projectId === activeProjectId
        const open = expanded && openNodes.has(project.projectId)
        return <div key={project.projectId} className="command-project-item">
          <div className="season-tree-row">
            <button type="button" role="treeitem" aria-level={1} data-node={project.projectId}
              aria-selected={selected} aria-expanded={open} aria-disabled={Boolean(blocked)}
              title={blocked ? project.displayName + "：" + blocked.message : project.displayName}
              aria-label={project.displayName}
              onClick={() => { if (!blocked) { openNode(project.projectId); navigate(project.projectId) } }}
              onDoubleClick={() => { if (!blocked && !expanded) { manualLayout.current = true; setExpanded(true); openNode(project.projectId) } }}
              className={cn("command-project-button", selected && "is-selected", blocked && "is-unsupported")}>
              <span className="command-project-icon"><FolderKanban className="size-4" /></span>
              {expanded && <span className="min-w-0 truncate">{project.displayName}{blocked && <small className="block text-warning">{blocked.label}</small>}</span>}
              {expanded && <span className="command-project-arrow"><ChevronRight className="size-4" /></span>}
            </button>
            {expanded && !blocked && <button type="button" className="season-expand" aria-label={(open ? "收起" : "展开") + project.displayName}
              aria-expanded={open} onClick={() => toggle(project.projectId)}><ChevronRight className={cn("size-4", open && "rotate-90")} /></button>}
            {expanded && <ProjectActions label={project.displayName}>
              <Button variant="outline" disabled={seasonProjectBusy(project) || multi.busy} onClick={() => onRename(project.projectId)}><Pencil />重命名项目</Button>
              {selected && <Button variant="outline" onClick={multi.convert} disabled={renameDisabled || multi.loading || Boolean(multi.error)}><Layers />设为多季项目</Button>}
              {!selected && <p className="text-xs text-muted-foreground">进入此项目后可设为多季项目。</p>}
              <Button variant="outline" className="text-destructive" disabled={seasonProjectBusy(project) || multi.busy || (selected && deleteDisabled)} onClick={() => onDelete(project.projectId)}><Trash2 />删除此项目</Button>
            </ProjectActions>}
          </div>
          <ProjectDrawer open={open && !blocked}>{destinations(project.projectId, project.displayName, 2)}</ProjectDrawer>
        </div>
      })}
      {multi.groups.map((group) => {
        const open = expanded && openNodes.has(group.seriesId)
        return <div key={group.seriesId} className="command-project-item">
          <div className="season-tree-row">
            <button type="button" role="treeitem" aria-level={1} data-node={group.seriesId} aria-label={group.name}
              aria-selected={activeSeriesId === group.seriesId} aria-expanded={open} title={group.name}
              onClick={() => { if (!expanded) { manualLayout.current = true; setExpanded(true); openNode(group.seriesId) } else toggle(group.seriesId) }}
              onDoubleClick={() => { manualLayout.current = true; setExpanded(true) }}
              className={cn("command-project-button", activeSeriesId === group.seriesId && "is-selected")}>
              <span className="command-project-icon"><Layers className="size-4" /></span>
              {expanded && <><span className="min-w-0 truncate">{group.name}</span><small className="season-count">{group.deleting ? "删除未完成" : group.seasons.length + " 季"}</small></>}
            </button>
            {expanded && <button type="button" className="season-expand" aria-label={(open ? "收起" : "展开") + group.name}
              aria-expanded={open} onClick={() => toggle(group.seriesId)}><ChevronRight className={cn("size-4", open && "rotate-90")} /></button>}
            {expanded && <ProjectActions label={group.name}>
              <Button variant="outline" disabled={multi.busy || group.deleting} onClick={() => multi.rename(group)}><Pencil />重命名多季项目</Button>
              <Button variant="outline" disabled={multi.busy || group.deleting || Boolean(multi.error)} onClick={() => multi.add(group)}><Plus />添加季</Button>
              <Button variant="outline" className="text-destructive" disabled={multi.busy || group.seasons.some((season) => seasonProjectBusy(projects.find((project) => project.projectId === season.projectId)))} onClick={() => multi.remove(group)}><Trash2 />删除整个多季项目</Button>
            </ProjectActions>}
          </div>
          <ProjectDrawer open={open}><div className="season-children" role="group" aria-label={group.name + "各季"}>
            {group.seasons.map((season) => {
              const project = projects.find((item) => item.projectId === season.projectId)
              const blocked = projectSelectionBlock(project)
              const seasonOpen = openNodes.has(season.projectId)
              return <div key={season.projectId}>
                <div className="season-tree-row">
                  <button type="button" role="treeitem" aria-level={2} data-node={season.projectId} data-parent={group.seriesId}
                    aria-selected={!multi.selectedGroupId && season.projectId === activeProjectId}
                    aria-expanded={seasonOpen} aria-disabled={Boolean(blocked) || group.deleting}
                    className="command-project-child min-w-0 flex-1" title={blocked?.message ?? seasonLabel(season)}
                    onClick={() => { if (!blocked && !group.deleting) { openNode(season.projectId); navigate(season.projectId) } }}>
                    <span className={cn("truncate", season.conflict && "text-warning")}>{seasonLabel(season)}</span>
                  </button>
                  <button type="button" className="season-expand" aria-label={(seasonOpen ? "收起" : "展开") + seasonLabel(season)}
                    aria-expanded={seasonOpen} onClick={() => toggle(season.projectId)}><ChevronRight className={cn("size-3.5", seasonOpen && "rotate-90")} /></button>
                  <ProjectActions label={group.name + " / " + seasonLabel(season)}>
                    <Button variant="outline" disabled={multi.busy || group.deleting || season.sealed || seasonProjectBusy(project)} onClick={() => multi.renumber(group, season)}><Pencil />修改季号</Button>
                    {season.sealed && <p className="text-xs text-muted-foreground">本季已有跨季封板记录，不能修改季号。</p>}
                    <Button variant="outline" className="text-destructive" disabled={multi.busy || group.deleting || seasonProjectBusy(project) || (season.projectId === activeProjectId && deleteDisabled)} onClick={() => onDelete(season.projectId)}><Trash2 />仅删除第 {season.seasonNumber} 季</Button>
                  </ProjectActions>
                </div>
                <ProjectDrawer open={seasonOpen && !blocked && !group.deleting}>{destinations(season.projectId, seasonLabel(season), 3)}</ProjectDrawer>
              </div>
            })}
          </div></ProjectDrawer>
        </div>
      })}
      {!projectsLoading && !projects.length && !multi.groups.length && expanded && <p className="p-4 text-center text-xs text-muted-foreground">还没有项目</p>}
    </nav>
    <div className="command-sidebar-footer">
      <AnimatedActionButton icon={Cloud} hoverIcon={CloudUpload} hoverIconClassName="!text-blue-400" label="新建空白项目"
        iconOnly={!expanded} title="新建空白项目" onClick={onCreate} disabled={multi.busy} className="command-sidebar-action" />
      <input ref={fileInputRef} className="sr-only" type="file" accept=".txt,.md,.docx" aria-label="导入剧本文件"
        onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) onImportScreenplay(file) }} />
      <button type="button" aria-label="导入剧本并新建项目" title="导入剧本并新建项目" onClick={() => fileInputRef.current?.click()}
        onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); const file = event.dataTransfer.files?.[0]; if (file) onImportScreenplay(file) }}
        className="command-import-project">
        <span className="command-import-icon grid shrink-0 place-items-center"><Plus className="size-4" /></span>
        {expanded && <span className="min-w-0 text-left"><strong className="block truncate text-sm">导入剧本及新建</strong><small className="text-[10px] text-muted-foreground">TXT / Markdown / DOCX</small></span>}
      </button>
    </div>
  </m.aside>
}
