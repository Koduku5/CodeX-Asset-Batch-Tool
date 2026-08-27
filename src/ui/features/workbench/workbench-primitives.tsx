export { EmptyState, SectionHeading, StatusDot } from "@/components/ui/feature-primitives"

export function WorkbenchProjectHeading({ projectName }: { projectName: string | null | undefined }) {
  const displayName = projectName ?? "未选择项目"
  return (
    <header className="command-workspace-project-heading">
      <h2 className="command-workspace-project-title" title={displayName} aria-live="polite">{displayName}</h2>
    </header>
  )
}
