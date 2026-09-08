import * as React from 'react'
import type { JsonRecord } from '@/lib/app-types'
import { browserApiFetch } from '@/services/browser-api-fetch.mjs'
import { validateGalleryExecutionSnapshot } from '../../../../shared/gallery-execution-contract.mjs'

type Draft = { baseUrl: string; username: string; password: string; maxWorkers: string; aspectRatio: string; imageSize: string }
type Catalog = { baseUrl: string; projects: JsonRecord[]; models: JsonRecord[] }
type Selection = { draft: Draft; catalog: Catalog | null; remoteProjectId: string; modelId: string }
const initial = (): Selection => ({ draft: { baseUrl: 'https://canvas.dopamine.video', username: '', password: '', maxWorkers: '2', aspectRatio: '1:1', imageSize: '1K' }, catalog: null, remoteProjectId: '', modelId: '' })
const request = async (projectId: string, method: string, body?: object, suffix = '') => {
 const response = await browserApiFetch(`/api/projects/${encodeURIComponent(projectId)}/generation-backend${suffix}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
 const envelope = await response.json()
 if (!response.ok || envelope?.ok !== true) throw new Error(envelope?.error?.message ?? '出图配置同步失败')
 return envelope.data
}
const validateState = (value: any) => {
 if (!value || !['api', 'builtin'].includes(value.backend) || typeof value.username !== 'string' || typeof value.connected !== 'boolean') throw new Error('出图配置响应无效')
 if (value.configuration !== null) validateGalleryExecutionSnapshot(value.configuration)
 return value
}

// Only explicit user edits issue PUTs. Initial render and project hydration are
// read-only, including when the server remembers an API selection.
export function useGenerationBackendConfig({ projectId, onBackendChange }: { projectId: string | null; onBackendChange: (backend: string) => void }) {
 const [selection, setSelection] = React.useState<Selection>(initial)
 const current = React.useRef(selection)
 const callbacks = React.useRef(onBackendChange); callbacks.current = onBackendChange
 const [ready, setReady] = React.useState(false), [syncing, setSyncing] = React.useState(false), [error, setError] = React.useState('')
 const [confirmed, setConfirmed] = React.useState(false)
 const selectedBackend = React.useRef('builtin')
 const epoch = React.useRef(0), change = React.useRef(0), readyRef = React.useRef(false)
 const writes = React.useRef<Promise<unknown>>(Promise.resolve())
 const commitLocal = (next: Selection) => { current.current = next; setSelection(next) }
 const hydrate = React.useCallback(async () => {
  const token = ++epoch.current
  readyRef.current = false; setReady(false); setSyncing(false); setConfirmed(false); setError(''); commitLocal(initial())
  if (!projectId) return
  try {
   const state = validateState(await request(projectId, 'GET'))
   if (token !== epoch.current) return
   const config = state.configuration
   if (config?.backend === 'api') commitLocal({ draft: { baseUrl: config.baseUrl, username: state.username, password: '', maxWorkers: String(config.maxWorkers), aspectRatio: config.aspectRatio, imageSize: config.imageSize },
    remoteProjectId: config.remoteProjectId, modelId: config.modelId, catalog: null })
   selectedBackend.current = state.backend
   callbacks.current(state.backend)
   setConfirmed(state.backend === 'builtin' || Boolean(config && state.connected))
   readyRef.current = true; setReady(true)
  } catch (cause) { if (token === epoch.current) setError(cause instanceof Error ? cause.message : '出图配置读取失败') }
 }, [projectId])
 React.useEffect(() => { void hydrate(); return () => { epoch.current++; readyRef.current = false } }, [hydrate])
 const synchronize = (next: Selection, backend = selectedBackend.current) => {
  if (!projectId || !readyRef.current) return Promise.resolve(false)
  const token = epoch.current, revision = ++change.current, id = projectId
  setSyncing(true); setConfirmed(false); setError('')
  const operation = writes.current.catch(() => {}).then(async () => {
   if (token !== epoch.current || revision !== change.current) return false
   await request(id, 'PUT', { backend })
   if (token !== epoch.current || revision !== change.current) return false
   if (backend === 'api') {
    const workers = Number(next.draft.maxWorkers)
    if (!next.catalog || !next.modelId || !next.remoteProjectId || !Number.isInteger(workers) || workers < 1 || workers > 16) return false
    validateState(await request(id, 'PUT', { backend: 'api', baseUrl: next.catalog.baseUrl, username: next.draft.username.trim(),
     remoteProjectId: next.remoteProjectId, modelId: next.modelId, maxWorkers: workers, aspectRatio: next.draft.aspectRatio, imageSize: next.draft.imageSize }))
   }
   return true
  }).then((complete) => {
   if (token === epoch.current && revision === change.current) setConfirmed(complete)
   return complete
  }).catch((cause) => {
   if (token === epoch.current && revision === change.current) setError(cause instanceof Error ? cause.message : '出图配置保存失败')
   return false
  }).finally(() => { if (token === epoch.current && revision === change.current) setSyncing(false) })
  writes.current = operation
  return operation
 }
 const changeBackend = (value: string) => {
  if (!readyRef.current || !['builtin', 'api'].includes(value)) return
  selectedBackend.current = value; callbacks.current(value); void synchronize(current.current, value)
 }
 const edit = (next: Selection) => { if (!readyRef.current) return; commitLocal(next); void synchronize(next) }
 const setDraft: React.Dispatch<React.SetStateAction<Draft>> = (value) => {
  const prior = current.current, draft = typeof value === 'function' ? value(prior.draft) : value
  const identityChanged = draft.baseUrl !== prior.draft.baseUrl || draft.username !== prior.draft.username
  const credentialsChanged = identityChanged || draft.password !== prior.draft.password
  edit({ ...prior, draft, ...(credentialsChanged ? { catalog: null } : {}), ...(identityChanged ? { modelId: '', remoteProjectId: '' } : {}) })
 }
 const connectCatalog = async () => {
  if (!projectId || !readyRef.current) throw new Error('请等待出图配置读取完成')
  const token = epoch.current, prior = current.current
  if (!prior.draft.baseUrl.trim() || !prior.draft.username.trim() || !prior.draft.password) throw new Error('请先填写服务地址、登录账号和密码')
  await writes.current
  const result = await request(projectId, 'POST', { baseUrl: prior.draft.baseUrl.trim(), username: prior.draft.username.trim(), password: prior.draft.password }, '/connect')
  if (token !== epoch.current || current.current !== prior) return null
  if (!result || typeof result.baseUrl !== 'string' || !Array.isArray(result.projects) || !Array.isArray(result.models) || !result.projects.length || !result.models.length
   || [...result.projects, ...result.models].some((entry) => typeof entry.id !== 'string' || typeof entry.name !== 'string')) throw new Error('没有读取到可用项目或生图模型')
  const next = { ...prior, catalog: result as Catalog,
   remoteProjectId: result.projects.some((p: JsonRecord) => String(p.id) === prior.remoteProjectId) ? prior.remoteProjectId : '',
   modelId: result.models.some((p: JsonRecord) => String(p.id) === prior.modelId) ? prior.modelId : '' }
  commitLocal(next); await synchronize(next)
  return result as Catalog
 }
 return { ...selection, ready, syncing, configurationError: error, configurationConfirmed: confirmed, hydrate, changeBackend, connectCatalog,
  setDraft, setModelId: (modelId: string) => edit({ ...current.current, modelId }),
  setRemoteProjectId: (remoteProjectId: string) => edit({ ...current.current, remoteProjectId }),
  flush: () => writes.current }
}
