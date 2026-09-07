import type { MultiSeasonGroup } from '@/features/workbench/multi-season-types'
import { controlAdapter } from '@/features/workbench/workbench-adapters'
import { validateSeasonMigrationPreview } from './season-migration-contract.mjs'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)
export function validateMultiSeasonNavigation(value: unknown): { groups: MultiSeasonGroup[] } {
  if (!record(value) || !Array.isArray(value.groups)) throw new Error('多季项目列表无效')
  const groupIds = new Set<string>()
  const projectIds = new Set<string>()
  for (const group of value.groups) {
    if (!record(group) || typeof group.seriesId !== 'string' || !/^series-[a-f0-9-]{36}$/.test(group.seriesId)
      || typeof group.name !== 'string' || !group.name || typeof group.deleting !== 'boolean' || !Array.isArray(group.seasons)
      || groupIds.has(group.seriesId)) throw new Error('多季项目数据无效')
    groupIds.add(group.seriesId)
    if (group.deletionOperationId !== undefined && (typeof group.deletionOperationId !== 'string'
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(group.deletionOperationId)
      || !Array.isArray(group.deletionProjectIds) || !group.deletionProjectIds.every(id))) throw new Error('删除恢复数据无效')
    for (const season of group.seasons) {
      if (!record(season) || !id(season.projectId) || typeof season.name !== 'string'
        || !Number.isInteger(season.seasonNumber) || Number(season.seasonNumber) < 1 || Number(season.seasonNumber) > 10000
        || typeof season.sealed !== 'boolean' || typeof season.conflict !== 'boolean'
        || projectIds.has(String(season.projectId))) throw new Error('季数据无效')
      projectIds.add(String(season.projectId))
    }
  }
  return value as { groups: MultiSeasonGroup[] }
}
export const multiSeasonRequest = async (suffix = '', method = 'GET', body?: unknown) =>
  controlAdapter.requestJson(`/api/multi-season-projects${suffix}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, suffix === '/preflight' ? validateSeasonMigrationPreview : method === 'GET' ? validateMultiSeasonNavigation : (value: unknown) => {
    if (!record(value) || typeof value.seriesId !== 'string') throw new Error('多季操作响应无效')
    return value
  }, '多季项目')
