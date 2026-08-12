import * as React from "react"

import type { JsonRecord, ToastState } from "@/features/workbench/workbench-types"

export function useWorkbenchAgentProposals({
  activeProjectId,
  confirmedProposalIds,
  markProposalConfirmed,
  notify,
  pauseCurrentTask,
  pauseTaskAllowed,
  pauseTaskId,
  projectBusy,
  refreshProjects,
  runTask,
}: {
  activeProjectId: string | null
  confirmedProposalIds: string[]
  markProposalConfirmed: (messageId: string) => Promise<boolean>
  notify: (message: string, tone?: ToastState["tone"]) => void
  pauseCurrentTask: (taskId: string | null) => Promise<unknown>
  pauseTaskAllowed: boolean
  pauseTaskId: string | null
  projectBusy: boolean
  refreshProjects: () => Promise<void>
  runTask: (action: string, scope?: {
    workbookEpisodeStart?: number | null
    workbookEpisodeEnd?: number | null
    workbookAssetTypes?: string[]
  }) => Promise<unknown>
}) {
  const confirmingAgentProposals = React.useRef(new Set<string>())
  const confirmAgentProposal = React.useCallback(async (message: JsonRecord) => {
    const proposal = message?.proposal
    const messageId = String(message?.messageId ?? "")
    const proposalKey = `${activeProjectId ?? ""}:${messageId}`
    if (!proposal || !messageId || confirmedProposalIds.includes(messageId)
      || confirmingAgentProposals.current.has(proposalKey)) return
    if (proposal.action === "pause-current-task" && !pauseTaskAllowed) {
      notify("当前项目没有可暂停的任务", "warning")
      return
    }
    if (!["pause-current-task", "refresh-project"].includes(proposal.action) && projectBusy) {
      notify("当前项目已有任务运行，请先暂停后再确认新操作", "warning")
      return
    }
    confirmingAgentProposals.current.add(proposalKey)
    try {
      if (!(await markProposalConfirmed(messageId))) return
      if (proposal.action === "pause-current-task") await pauseCurrentTask(pauseTaskId)
      else if (proposal.action === "refresh-project") await refreshProjects()
      else await runTask(proposal.action, {
        workbookEpisodeStart: proposal.workbookEpisodeStart ?? null,
        workbookEpisodeEnd: proposal.workbookEpisodeEnd ?? null,
        workbookAssetTypes: proposal.workbookAssetTypes ?? [],
      })
    } finally {
      confirmingAgentProposals.current.delete(proposalKey)
    }
  }, [activeProjectId, confirmedProposalIds, markProposalConfirmed, notify, pauseCurrentTask, pauseTaskAllowed, pauseTaskId, projectBusy, refreshProjects, runTask])

  return { confirmAgentProposal }
}
