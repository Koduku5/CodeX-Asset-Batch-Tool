import * as React from "react"

import {
  controlAdapter,
  workspaceAdapter,
} from "@/features/workbench/workbench-adapters"
import {
  projectNameFromScreenplay,
  safeMessage,
} from "@/features/workbench/workbench-utils"
import {
  type JsonRecord,
  type ProjectCard,
  type ToastState,
} from "@/features/workbench/workbench-types"
import {
  createProjectSelectionCoordinator,
  projectIsSelectable,
  projectSelectionBlock,
  resolveSelectableProjectId,
} from "@/features/workbench/project-selection-coordinator.mjs"
import { createLatestRequestGate } from "@/services/latest-request-gate.mjs"
import {
  areProjectCardsSemanticallyEqual,
  areWorkbenchSnapshotsSemanticallyEqual,
  createWorkbenchFreshnessStore,
} from "@/services/workbench-semantic-publication.mjs"

type Notify = (message: string, tone?: ToastState["tone"]) => void

type WorkbenchProjectOptions = {
  drawerOpen: boolean
  notify: Notify
  setBusyAction: React.Dispatch<React.SetStateAction<string | null>>
}

type DeleteProjectOptions = {
  onDeleted: (projectId: string) => void
}

export function useWorkbenchProjects({ drawerOpen, notify, setBusyAction }: WorkbenchProjectOptions) {
  const [projects, setProjects] = React.useState<ProjectCard[]>([])
  const [activeProjectId, setActiveProjectId] = React.useState<string | null>(null)
  const [selectionRevision, setSelectionRevision] = React.useState(0)
  const [snapshot, setSnapshot] = React.useState<JsonRecord | null>(null)
  const [snapshotProjectId, setSnapshotProjectId] = React.useState<string | null>(null)
  const [snapshotRequestStale, setSnapshotRequestStale] = React.useState(true)
  const [projectsLoading, setProjectsLoading] = React.useState(true)
  const [desktopHost, setDesktopHost] = React.useState(false)
  const [newProjectOpen, setNewProjectOpen] = React.useState(false)
  const [newProjectName, setNewProjectName] = React.useState("")
  const [renameProjectOpen, setRenameProjectOpen] = React.useState(false)
  const [renameProjectName, setRenameProjectName] = React.useState("")
  const [renameProjectTarget, setRenameProjectTarget] = React.useState<ProjectCard | null>(null)
  const [deleteProjectOpen, setDeleteProjectOpen] = React.useState(false)
  const [deletionProject, setDeletionProject] = React.useState<ProjectCard | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)
  const projectButtonRefs = React.useRef(new Map<string, HTMLButtonElement>())
  const projectsRef = React.useRef<ProjectCard[]>([])
  const activeProjectIdRef = React.useRef<string | null>(null)
  const selectionIntent = React.useRef(0)
  const selectionCoordinator = React.useRef<ReturnType<typeof createProjectSelectionCoordinator> | null>(null)
  const projectListGate = React.useRef(createLatestRequestGate())
  const snapshotGate = React.useRef(createLatestRequestGate())
  const [freshnessStore] = React.useState(createWorkbenchFreshnessStore)

  const activeProject = projects.find((project) => (
    project.projectId === activeProjectId && projectIsSelectable(project)
  )) ?? null
  const snapshotAvailable = Boolean(activeProjectId && snapshot && snapshotProjectId === activeProjectId)
  const snapshotStale = Boolean(activeProjectId) && (!snapshotAvailable || snapshotRequestStale)
  activeProjectIdRef.current = activeProjectId
  projectsRef.current = projects
  if (!selectionCoordinator.current) {
    selectionCoordinator.current = createProjectSelectionCoordinator({
      selectProject: (input: { projectId: string; expectedRevision: number }) => workspaceAdapter.selectProject(input),
    })
  }
  selectionCoordinator.current.synchronize(activeProjectId, selectionRevision)

  const refreshProjects = React.useCallback(async (quiet = false) => {
    const requestToken = projectListGate.current.begin()
    if (!quiet) setProjectsLoading(true)
    try {
      const result = await workspaceAdapter.listProjects()
      if (!projectListGate.current.isCurrent(requestToken)) return
      const next = result.projects as ProjectCard[]
      projectsRef.current = next
      freshnessStore.reconcileProjects(next)
      setProjects((current) => {
        const unchanged = areProjectCardsSemanticallyEqual(current, next)
        return unchanged ? current : next
      })
      setActiveProjectId((current) => resolveSelectableProjectId(next, current))
    } catch (error) {
      if (projectListGate.current.isCurrent(requestToken) && !quiet) {
        notify(safeMessage(error, "项目列表读取失败"), "error")
      }
    } finally {
      if (projectListGate.current.isCurrent(requestToken)) setProjectsLoading(false)
    }
  }, [freshnessStore, notify])

  const selectProject = React.useCallback(async (projectId: string) => {
    const targetProject = projectsRef.current.find((project) => project.projectId === projectId)
    const selectionBlock = projectSelectionBlock(targetProject)
    if (selectionBlock) {
      notify(selectionBlock.message, "warning")
      return false
    }
    if (projectId === activeProjectIdRef.current && !selectionCoordinator.current?.isRunning()) return true
    const intent = ++selectionIntent.current
    let committedProjectId: string | null = projectId
    setSnapshotRequestStale(true)
    if (desktopHost) {
      const result = await selectionCoordinator.current!.request(projectId)
      if (intent !== selectionIntent.current) return false
      setSelectionRevision(result.selectionRevision)
      if (result.error) notify(safeMessage(result.error, "切换项目失败"), "error")
      if (!result.changed) return result.projectId === projectId && !result.error
      committedProjectId = result.projectId
      setActiveProjectId(result.projectId)
    } else {
      activeProjectIdRef.current = projectId
      setSelectionRevision((value) => value + 1)
      setActiveProjectId(projectId)
    }
    setSnapshot(null)
    setSnapshotProjectId(null)
    return committedProjectId === projectId
  }, [desktopHost, notify])

  const readProjectSelectionIntent = React.useCallback(() => selectionIntent.current, [])

  const focusProjectFromKey = React.useCallback((event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const lastIndex = projects.length - 1
    const nextIndex = event.key === "ArrowRight" || event.key === "ArrowDown"
      ? Math.min(lastIndex, index + 1)
      : event.key === "ArrowLeft" || event.key === "ArrowUp"
        ? Math.max(0, index - 1)
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? lastIndex
            : null
    if (nextIndex == null || nextIndex === index) return
    event.preventDefault()
    projectButtonRefs.current.get(projects[nextIndex].projectId)?.focus()
  }, [projects])

  const createProject = React.useCallback(async () => {
    if (!newProjectName.trim()) return
    setBusyAction("create-project")
    try {
      const created = await controlAdapter.createProject({ displayName: newProjectName })
      setNewProjectOpen(false)
      setNewProjectName("")
      await refreshProjects()
      await selectProject(created.projectId)
      notify(`项目“${created.displayName}”已创建`)
      return created.projectId as string
    } catch (error) {
      notify(safeMessage(error, "新建项目失败"), "error")
    } finally {
      setBusyAction(null)
    }
  }, [newProjectName, notify, refreshProjects, selectProject, setBusyAction])

  const renameCurrentProject = React.useCallback(async () => {
    const target = renameProjectTarget ?? activeProject
    if (!target || !renameProjectName.trim()) return
    setBusyAction("rename-project")
    try {
      const renamed = await controlAdapter.renameProject({ projectId: target.projectId, displayName: renameProjectName })
      setProjects((items) => items.map((project) => project.projectId === renamed.projectId
        ? { ...project, displayName: renamed.displayName }
        : project))
      setRenameProjectOpen(false)
      notify(`当前项目已重命名为“${renamed.displayName}”`)
    } catch (error) {
      notify(safeMessage(error, "项目重命名失败"), "error")
    } finally {
      setBusyAction(null)
    }
  }, [activeProject, renameProjectTarget, notify, renameProjectName, setBusyAction])

  const deleteCurrentProject = React.useCallback(async ({ onDeleted }: DeleteProjectOptions) => {
    if (!deletionProject) return
    const projectId = deletionProject.projectId
    const projectName = deletionProject.displayName
    setBusyAction("delete-project")
    try {
      await controlAdapter.deleteProject({ projectId })
      const remaining = projects.filter((project) => project.projectId !== projectId)
      projectsRef.current = remaining
      freshnessStore.reconcileProjects(remaining)
      setProjects(remaining)
      onDeleted(projectId)
      setActiveProjectId((current) => current === projectId
        ? resolveSelectableProjectId(remaining, null)
        : resolveSelectableProjectId(remaining, current))
      if (activeProjectIdRef.current === projectId) {
        setSnapshot(null)
        setSnapshotProjectId(null)
        setSnapshotRequestStale(true)
      }
      setDeleteProjectOpen(false)
      notify(`项目“${projectName}”已删除`, "warning")
      void refreshProjects(true)
    } catch (error) {
      notify(safeMessage(error, "项目删除失败"), "error")
    } finally {
      setBusyAction(null)
    }
  }, [deletionProject, freshnessStore, notify, projects, refreshProjects, setBusyAction])

  const changeDeleteProjectOpen = React.useCallback((open: boolean, projectId?: string) => {
    if (open) setDeletionProject(projectsRef.current.find((project) => project.projectId === (projectId ?? activeProjectIdRef.current)) ?? null)
    setDeleteProjectOpen(open)
  }, [])

  const createProjectFromScreenplay = React.useCallback(async (file: File) => {
    setBusyAction("import-screenplay")
    try {
      const created = await controlAdapter.createProjectFromScreenplay({
        displayName: projectNameFromScreenplay(file.name),
        file,
      })
      await refreshProjects()
      await selectProject(created.projectId)
      notify(`剧本已导入，项目“${created.displayName}”已创建`)
      return created.projectId as string
    } catch (error) {
      notify(safeMessage(error, "导入剧本并新建项目失败"), "error")
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ""
      setBusyAction(null)
    }
  }, [notify, refreshProjects, selectProject, setBusyAction])

  const openDirectory = React.useCallback(async (kind: "project" | "output") => {
    if (!activeProjectId) return
    try {
      await workspaceAdapter.openProjectDirectory({ projectId: activeProjectId, kind })
      notify(kind === "project" ? "项目文件夹已打开" : "输出文件夹已打开")
    } catch (error) {
      notify(safeMessage(error, "目录打开失败"), "warning")
    }
  }, [activeProjectId, notify])

  const refreshActiveProjectState = React.useCallback(async () => {
    const projectId = activeProjectId
    await refreshProjects(true)
    if (!projectId) return
    const snapshotRequestToken = snapshotGate.current.begin()
    if (activeProjectIdRef.current === projectId) setSnapshotRequestStale(true)
    try {
      const result = await workspaceAdapter.getSnapshot({ projectId, selectionRevision })
      if (activeProjectIdRef.current === projectId && snapshotGate.current.isCurrent(snapshotRequestToken)) {
        freshnessStore.publish(projectId, result.snapshot.observedAt)
        setSnapshot((current) => areWorkbenchSnapshotsSemanticallyEqual(current, result.snapshot) ? current : result.snapshot)
        setSnapshotProjectId(projectId)
        setSnapshotRequestStale(false)
      }
    } catch (error) {
      if (activeProjectIdRef.current === projectId && snapshotGate.current.isCurrent(snapshotRequestToken)) {
        setSnapshotRequestStale(true)
        notify(safeMessage(error, "人工确认后的项目状态刷新失败"), "warning")
      }
    }
  }, [activeProjectId, freshnessStore, notify, refreshProjects, selectionRevision])

  React.useEffect(() => {
    setDesktopHost(typeof window.kaDesktopBridge?.setStudioDrawerOpen === "function")
  }, [])

  React.useEffect(() => {
    if (drawerOpen) return
    let cancelled = false
    let timer = 0
    let initial = true
    const poll = async () => {
      await refreshProjects(!initial)
      initial = false
      if (!cancelled) timer = window.setTimeout(poll, document.hidden ? 12000 : 3000)
    }
    timer = window.setTimeout(poll, 220)
    const refreshWhenVisible = () => {
      if (document.hidden || cancelled) return
      window.clearTimeout(timer)
      timer = window.setTimeout(poll, 0)
    }
    document.addEventListener("visibilitychange", refreshWhenVisible)
    return () => {
      cancelled = true
      projectListGate.current.invalidate()
      document.removeEventListener("visibilitychange", refreshWhenVisible)
      window.clearTimeout(timer)
    }
  }, [drawerOpen, refreshProjects])

  React.useEffect(() => {
    if (!activeProjectId) {
      snapshotGate.current.invalidate()
      setSnapshot(null)
      setSnapshotProjectId(null)
      setSnapshotRequestStale(false)
      return
    }
    setSnapshotRequestStale(true)
    let cancelled = false
    let timer = 0
    const poll = async () => {
      const snapshotRequestToken = snapshotGate.current.begin()
      try {
        const result = await workspaceAdapter.getSnapshot({ projectId: activeProjectId, selectionRevision })
        if (!cancelled && snapshotGate.current.isCurrent(snapshotRequestToken)) {
          freshnessStore.publish(activeProjectId, result.snapshot.observedAt)
          setSnapshot((current) => areWorkbenchSnapshotsSemanticallyEqual(current, result.snapshot) ? current : result.snapshot)
          setSnapshotProjectId(activeProjectId)
          setSnapshotRequestStale(false)
        }
        const delay = Math.max(750, Math.min(5000, Number(result.snapshot.pollAfterMs) || 1500))
        if (!cancelled) timer = window.setTimeout(poll, delay)
      } catch (error) {
        if (!cancelled) {
          if (snapshotGate.current.isCurrent(snapshotRequestToken)) {
            setSnapshotRequestStale(true)
            notify(safeMessage(error, "项目状态读取失败"), "warning")
          }
          timer = window.setTimeout(poll, 4000)
        }
      }
    }
    timer = window.setTimeout(poll, 220)
    return () => {
      cancelled = true
      snapshotGate.current.invalidate()
      window.clearTimeout(timer)
    }
  }, [activeProjectId, freshnessStore, notify, selectionRevision])

  return {
    activeProject,
    activeProjectId,
    createProject,
    createProjectFromScreenplay,
    deleteCurrentProject,
    deleteProjectOpen,
    deletionProject,
    desktopHost,
    fileInputRef,
    focusProjectFromKey,
    freshnessStore,
    newProjectName,
    newProjectOpen,
    openDirectory,
    projectButtonRefs,
    projects,
    projectsLoading,
    readProjectSelectionIntent,
    refreshActiveProjectState,
    refreshProjects,
    renameCurrentProject,
    renameProjectName,
    renameProjectOpen,
    openProjectRename: (projectId: string) => {
      const target = projectsRef.current.find((project) => project.projectId === projectId)
      if (!target) return
      setRenameProjectTarget(target)
      setRenameProjectName(target.displayName)
      setRenameProjectOpen(true)
    },
    selectProject,
    setDeleteProjectOpen: changeDeleteProjectOpen,
    setNewProjectName,
    setNewProjectOpen,
    setRenameProjectName,
    setRenameProjectOpen,
    snapshot,
    snapshotAvailable,
    snapshotStale,
  }
}
