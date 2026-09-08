import type { ProjectCard } from './workbench-types'
import type { MigrationPreview } from '@/features/series/season-migration-preview'

export type SeasonNode = { projectId: string; name: string; seasonNumber: number; sealed: boolean; conflict: boolean }
export type MultiSeasonGroup = { seriesId: string; name: string; deleting: boolean; seasons: SeasonNode[]
  deletionOperationId?: string; deletionProjectIds?: string[] }
export type SeasonDialogKind = 'convert' | 'add' | 'rename' | 'renumber' | 'delete'
export type SeasonDialogState = {
  kind: SeasonDialogKind
  group: MultiSeasonGroup | null
  projectId: string | null
  name: string
  seasonNumber: string
  mode: 'new' | 'existing'
  operationId: string
  migrationPlan?: MigrationPreview | null
}
export type MultiSeasonNavigation = {
  groups: MultiSeasonGroup[]
  selectedGroupId: string | null
  activeGroup: MultiSeasonGroup | null
  loading: boolean
  error: string
  busy: boolean
  selectGroup: (group: MultiSeasonGroup) => void
  convert: () => void
  rename: (group?: MultiSeasonGroup) => void
  remove: (group?: MultiSeasonGroup) => void
  add: (group: MultiSeasonGroup) => void
  renumber: (group: MultiSeasonGroup, season: SeasonNode) => void
}
export const seasonProjectBusy = (project: ProjectCard | undefined) => !project
  || project.availability !== 'available'
  || ['running', 'queued', 'pausing', 'recovering', 'unknown'].includes(String(project.statusSummary.state))

export const seasonLabel = (season: SeasonNode) => `第 ${season.seasonNumber} 季${season.conflict ? ` · ${season.name}（季号冲突）` : ''}`
