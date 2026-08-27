import * as React from "react"
import {
  ArrowRight,
  CircleDot,
  Cloud,
  CloudUpload,
  FileOutput,
  FolderKanban,
  FolderOpen,
  Images,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Waves,
  WandSparkles,
} from "lucide-react"
import { AnimatePresence } from "motion/react"
import * as m from "motion/react-m"

import { AnimatedActionButton } from "@/components/ui/animated-action-button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { preloadPromptStudioDrawer } from "@/features/prompt-studio/prompt-studio-loader"
import type { WorkbenchDestination } from "@/features/workbench/workbench-command-center-types"
import type { ProjectCard } from "@/features/workbench/workbench-types"
import { cn } from "@/lib/utils"

const DESTINATIONS: readonly {
  id: WorkbenchDestination
  label: string
  icon: typeof Waves
}[] = [
  { id: "monitor", label: "监听", icon: Waves },
  { id: "prompt", label: "Prompt Studio", icon: WandSparkles },
  { id: "gallery", label: "图库", icon: Images },
  { id: "trash", label: "回收站", icon: Trash2 },
]

const SIDEBAR_SECTION_TRANSITION = {
  duration: 0.3,
  ease: [0.22, 1, 0.36, 1] as const,
}

function SidebarAction({
  children,
  disabled,
  icon: Icon,
  onClick,
}: {
  children: React.ReactNode
  disabled?: boolean
  icon: typeof Pencil
  onClick: () => void
}) {
  const [isHovered, setIsHovered] = React.useState(false)
  const active = isHovered && !disabled

  return (
    <m.button
      type="button"
      disabled={disabled}
      onClick={onClick}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onFocus={() => setIsHovered(true)}
      onBlur={() => setIsHovered(false)}
      whileHover={disabled ? undefined : { scale: 1.02 }}
      whileTap={{ scale: 0.96 }}
      className="command-sidebar-action"
    >
      <span className="relative grid size-4 shrink-0 place-items-center">
        <m.span
          animate={{ rotate: active ? 45 : 0 }}
          transition={{ type: "spring", stiffness: 400, damping: 25 }}
        >
          <Icon className="size-4" />
        </m.span>
      </span>
      <span className="relative h-[18px] min-w-0 overflow-hidden">
        <m.span animate={{ y: active ? -18 : 0 }} transition={{ type: "spring", stiffness: 400, damping: 25 }} className="flex flex-col">
          <span className="block h-[18px] truncate leading-[18px]">{children}</span>
          <span className="block h-[18px] truncate leading-[18px]" aria-hidden="true">{children}</span>
        </m.span>
      </span>
    </m.button>
  )
}

export function WorkbenchCommandSidebar({
  activeProjectId,
  busyAction,
  createFromScreenplay,
  deleteDisabled,
  destination,
  destinationButtonRefs,
  fileInputRef,
  focusProjectFromKey,
  onCreate,
  onDelete,
  onDestination,
  onOpenOutputDirectory,
  onOpenProjectDirectory,
  onRename,
  projectButtonRefs,
  projects,
  projectsLoading,
  renameDisabled,
  selectProject,
}: {
  activeProjectId: string | null
  busyAction: string | null
  createFromScreenplay: (file: File) => void
  deleteDisabled: boolean
  destination: WorkbenchDestination
  destinationButtonRefs: React.RefObject<Map<WorkbenchDestination, HTMLButtonElement>>
  fileInputRef: React.RefObject<HTMLInputElement | null>
  focusProjectFromKey: (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => void
  onCreate: () => void
  onDelete: () => void
  onDestination: (destination: WorkbenchDestination) => void
  onOpenOutputDirectory: () => void
  onOpenProjectDirectory: () => void
  onRename: () => void
  projectButtonRefs: React.RefObject<Map<string, HTMLButtonElement>>
  projects: ProjectCard[]
  projectsLoading: boolean
  renameDisabled: boolean
  selectProject: (projectId: string) => void
}) {
  const [expanded, setExpanded] = React.useState(true)
  const [expandedProjectId, setExpandedProjectId] = React.useState<string | null>(activeProjectId)
  const manualLayout = React.useRef(false)

  React.useEffect(() => {
    if (expanded && activeProjectId) setExpandedProjectId(activeProjectId)
  }, [activeProjectId, expanded])

  React.useEffect(() => {
    if (!expanded) setExpandedProjectId(null)
  }, [expanded])

  React.useEffect(() => {
    const compact = window.matchMedia("(max-width: 1050px)")
    const apply = () => {
      if (!manualLayout.current) setExpanded(!compact.matches)
    }
    apply()
    const onChange = () => {
      manualLayout.current = false
      apply()
    }
    compact.addEventListener("change", onChange)
    return () => compact.removeEventListener("change", onChange)
  }, [])

  return (
    <m.aside
      className="command-sidebar"
      aria-label="项目空间"
      data-expanded={expanded}
      initial={false}
      animate={{
        width: expanded ? 240 : 64,
        paddingLeft: expanded ? 14 : 10,
        paddingRight: expanded ? 14 : 10,
      }}
      transition={SIDEBAR_SECTION_TRANSITION}
    >
      <div className="command-sidebar-header">
        <Tooltip>
          <TooltipTrigger asChild>
            <m.button
              type="button"
              whileHover={{ scale: 0.96 }}
              whileTap={{ scale: 0.9 }}
              onClick={() => {
                manualLayout.current = true
                setExpanded((value) => !value)
              }}
              aria-label={expanded ? "收起项目栏" : "展开项目栏"}
              aria-expanded={expanded}
              className="command-logo"
            >
              <CircleDot className="size-5" />
            </m.button>
          </TooltipTrigger>
          {!expanded && <TooltipContent side="right">展开项目栏</TooltipContent>}
        </Tooltip>
        <m.div
          aria-hidden={!expanded}
          initial={false}
          animate={{ opacity: expanded ? 1 : 0, x: expanded ? 0 : -8 }}
          transition={SIDEBAR_SECTION_TRANSITION}
          className="command-sidebar-brand min-w-0 overflow-hidden whitespace-nowrap"
        >
          <p className="command-kicker">Asset production</p>
          <h1 className="truncate text-base font-semibold">KA Batch</h1>
        </m.div>
      </div>

      <m.div
        aria-hidden={!expanded}
        inert={!expanded}
        initial={false}
        animate={{
          height: expanded ? "auto" : 0,
          marginBottom: expanded ? 10 : 0,
          opacity: expanded ? 1 : 0,
        }}
        transition={SIDEBAR_SECTION_TRANSITION}
        className="command-sidebar-expanded-controls overflow-hidden"
      >
        <p className="command-kicker whitespace-nowrap px-1 pt-1">项目</p>
        <div className="command-project-actions">
          <SidebarAction icon={ArrowRight} onClick={onRename} disabled={renameDisabled}>重命名当前项目</SidebarAction>
          <AnimatedActionButton
            icon={Cloud}
            hoverIcon={CloudUpload}
            hoverIconClassName="!text-blue-400"
            label="新建空白项目"
            onClick={onCreate}
            className="command-sidebar-action"
          />
          <AnimatedActionButton
            destructive
            interaction="shake"
            icon={Trash2}
            label="删除当前项目"
            onClick={onDelete}
            disabled={deleteDisabled}
            className="command-sidebar-action is-destructive"
          />
        </div>
      </m.div>
      <nav className="command-project-list" role="listbox" aria-label="项目列表">
        {projectsLoading && !projects.length && Array.from({ length: 3 }).map((_, index) => <div key={index} className="h-11 animate-pulse-soft rounded-xl bg-muted" />)}
        {projects.map((project, index) => {
          const selected = project.projectId === activeProjectId
          const projectOpen = selected && expandedProjectId === project.projectId
          const menuOpen = expanded && projectOpen
          return (
            <div key={project.projectId} className="command-project-item" data-menu={menuOpen ? "open" : "closed"}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    ref={(node) => {
                      if (node) projectButtonRefs.current.set(project.projectId, node)
                      else projectButtonRefs.current.delete(project.projectId)
                    }}
                    type="button"
                    role="option"
                    aria-label={!expanded ? project.displayName : undefined}
                    aria-selected={selected}
                    aria-expanded={menuOpen}
                    onKeyDown={(event) => focusProjectFromKey(event, index)}
                    onClick={() => {
                      if (selected) {
                        setExpandedProjectId((value) => value === project.projectId ? null : project.projectId)
                        return
                      }
                      setExpandedProjectId(project.projectId)
                      onDestination("monitor")
                      selectProject(project.projectId)
                    }}
                    className={cn("command-project-button", selected && "is-selected")}
                  >
                    <span className="command-project-icon"><FolderKanban className="size-4" /></span>
                    {expanded && <span className="min-w-0 flex-1 truncate">{project.displayName}</span>}
                    {expanded && <span className="command-project-arrow"><ArrowRight className="size-4" /></span>}
                  </button>
                </TooltipTrigger>
                {!expanded && <TooltipContent side="right">{project.displayName}</TooltipContent>}
              </Tooltip>

              <div className="command-project-children" aria-label={`${project.displayName}工作区与文件夹`}>
                    <span
                      className="command-project-indicator"
                      style={{ transform: `translateY(${DESTINATIONS.findIndex((item) => item.id === destination) * 34}px)` }}
                      aria-hidden="true"
                    />
                    <div className="contents" role="tablist" aria-label={`${project.displayName}工作区`}>
                      {DESTINATIONS.map((item) => (
                        <button
                          key={item.id}
                          ref={(node) => {
                            if (!selected) return
                            if (node) destinationButtonRefs.current.set(item.id, node)
                            else destinationButtonRefs.current.delete(item.id)
                          }}
                          type="button"
                          role="tab"
                          aria-selected={destination === item.id}
                          aria-current={destination === item.id ? "page" : undefined}
                          className="command-project-child"
                          onPointerEnter={item.id === "prompt" ? preloadPromptStudioDrawer : undefined}
                          onFocus={item.id === "prompt" ? preloadPromptStudioDrawer : undefined}
                          onClick={() => onDestination(item.id)}
                        >
                          {item.label}
                          {destination === item.id && <ArrowRight className="size-3" />}
                        </button>
                      ))}
                    </div>
                    <button type="button" className="command-project-child command-project-directory" onClick={onOpenProjectDirectory}>
                      项目文件夹<FolderOpen className="size-3.5" aria-hidden="true" />
                    </button>
                    <button type="button" className="command-project-child" onClick={onOpenOutputDirectory}>
                      输出文件夹<FileOutput className="size-3.5" aria-hidden="true" />
                    </button>
              </div>

              <AnimatePresence>
                {!expanded && projectOpen && (
                  <m.div initial={{ opacity: 0, x: -8, scale: 0.98 }} animate={{ opacity: 1, x: 0, scale: 1 }} exit={{ opacity: 0, x: -8, scale: 0.98 }} className="command-project-flyout">
                    <strong className="truncate px-2 py-1 text-xs">{project.displayName}</strong>
                    {DESTINATIONS.map((item) => {
                      const Icon = item.icon
                      return (
                        <button
                          key={item.id}
                          ref={(node) => {
                            if (!selected) return
                            if (node) destinationButtonRefs.current.set(item.id, node)
                            else destinationButtonRefs.current.delete(item.id)
                          }}
                          type="button"
                          className={cn("command-project-flyout-item", destination === item.id && "is-active")}
                          onClick={() => onDestination(item.id)}
                        >
                          <Icon className="size-3.5" />{item.label}
                        </button>
                      )
                    })}
                    <span className="command-project-flyout-divider" aria-hidden="true" />
                    <button type="button" className="command-project-flyout-item" onClick={onOpenProjectDirectory}>
                      <FolderOpen className="size-3.5" />项目文件夹
                    </button>
                    <button type="button" className="command-project-flyout-item" onClick={onOpenOutputDirectory}>
                      <FileOutput className="size-3.5" />输出文件夹
                    </button>
                  </m.div>
                )}
              </AnimatePresence>
            </div>
          )
        })}
        {!projectsLoading && !projects.length && expanded && <p className="px-2 py-4 text-center text-xs text-muted-foreground">还没有项目</p>}
      </nav>

      <input ref={fileInputRef} className="sr-only" type="file" accept=".txt,.md,.docx" aria-label="导入剧本文件" onChange={(event) => event.target.files?.[0] && createFromScreenplay(event.target.files[0])} />
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label="导入剧本及新建"
            disabled={busyAction === "screenplay-project"}
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault()
              const file = event.dataTransfer.files?.[0]
              if (file) createFromScreenplay(file)
            }}
            className="command-import-project"
          >
            <span className="command-import-icon">{busyAction === "screenplay-project" ? <RefreshCw className="size-4 animate-spin" /> : <Plus className="size-4" />}</span>
            {expanded && <span className="min-w-0 text-left"><strong className="block truncate text-sm">导入剧本及新建</strong><small className="text-[10px] text-muted-foreground">TXT / Markdown / DOCX</small></span>}
          </button>
        </TooltipTrigger>
        {!expanded && <TooltipContent side="right">导入剧本及新建</TooltipContent>}
      </Tooltip>

    </m.aside>
  )
}
