import { Pause } from "lucide-react"

import { TaskProgressCard } from "@/components/task-progress-card"
import { Button } from "@/components/ui/button"
import { preparationTaskIsActive } from "@/features/generation/controls/preparation-task-state.mjs"
import type { JsonRecord } from "@/lib/app-types"
import { taskProgressForBuiltinGenerationRun } from "@/services/task-progress.mjs"

export function GenerationProgress({ onStop, runStatus, stopping, task }: {
  onStop: () => void
  runStatus: JsonRecord | null
  stopping: boolean
  task: JsonRecord | null
}) {
  const display = taskProgressForBuiltinGenerationRun(runStatus, task)
  const stopAction = preparationTaskIsActive(display.task)
    ? <Button variant="outline" size="sm" onClick={onStop} disabled={stopping}>
        <Pause />{stopping ? "正在暂停" : "暂停任务"}
      </Button>
    : undefined
  return <TaskProgressCard action={stopAction} progress={display.progress} task={display.task} compact />
}
