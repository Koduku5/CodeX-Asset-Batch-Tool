import { TaskProgressCard } from "@/components/task-progress-card"
import type { JsonRecord } from "@/lib/app-types"

export function GenerationProgress({ task }: { task: JsonRecord | null }) {
  return <TaskProgressCard task={task} compact />
}
