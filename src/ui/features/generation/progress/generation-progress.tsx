import { Square } from "lucide-react"

import { TaskProgressCard } from "@/components/task-progress-card"
import { Button } from "@/components/ui/button"
import { preparationTaskIsActive } from "@/features/generation/controls/preparation-task-state.mjs"
import type { JsonRecord } from "@/lib/app-types"

export function GenerationProgress({ onStop, stopping, task }: {
  onStop: () => void
  stopping: boolean
  task: JsonRecord | null
}) {
  const stopAction = preparationTaskIsActive(task)
    ? <Button variant="outline" size="sm" onClick={onStop} disabled={stopping}>
        <Square />{stopping ? "正在停止" : "停止并回滚"}
      </Button>
    : undefined
  return <TaskProgressCard action={stopAction} task={task} compact />
}
