import * as React from 'react'
import type { GalleryStyle } from '@/features/gallery/gallery-style-types'
import { controlAdapter } from '@/services/application-adapters'
import { browserApiResourceUrl } from '@/services/browser-api-fetch.mjs'
import { validateSeriesGalleryHead, validateSeriesStyleCatalog } from '@/services/gallery-style-contract.mjs'

export type SharedStyle = GalleryStyle & { localStyleId: string | null; localImageId: string | null;
  sharedImageId: string | null; sourceUpdated: boolean; waiting: boolean; owned: boolean; entityName: string;
  usedSeasons?: readonly { projectId: string; seasonNumber: number }[] }
type Catalog = { version: number; projectId: string; generation: string; styles: SharedStyle[] }
type Request = (projectId: string, path: string, method?: string, body?: object) => Promise<unknown>
const requestSeries: Request = (projectId, path, method, body) => controlAdapter.seriesRequest(projectId, path, method, body)

export function useSeriesGallery({ projectId, enabled, onChanged, request = requestSeries }: {
  projectId: string | null; enabled: boolean; onChanged: () => Promise<void>; request?: Request
}) {
  const [styles, setStyles] = React.useState<SharedStyle[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [consumerActive, setConsumerActive] = React.useState(false)
  const generation = React.useRef(0)
  const catalogGeneration = React.useRef<string | null>(null)
  const reloadNeeded = React.useRef(true)
  const activeContext = React.useRef('')
  activeContext.current = `${enabled}\0${consumerActive}\0${projectId ?? ''}`
  const onChange = React.useRef(onChanged); onChange.current = onChanged
  const busy = React.useRef(false)
  const apply = (value: unknown, id: string) => {
    const catalog = validateSeriesStyleCatalog(value) as Catalog
    if (catalog.projectId !== id) throw new Error('系列图库响应项目不一致')
    catalogGeneration.current = catalog.generation
    reloadNeeded.current = false
    setStyles(catalog.styles)
  }
  const load = React.useCallback(async ({ quiet = false } = {}) => {
    if (!projectId || !enabled || !consumerActive || busy.current) return
    const token = ++generation.current
    const context = activeContext.current
    if (!quiet) setLoading(true)
    setError('')
    try {
      const result = await request(projectId, '/gallery')
      if (token === generation.current && context === activeContext.current) apply(result, projectId)
    } catch (cause) {
      if (token === generation.current && context === activeContext.current) {
        reloadNeeded.current = true
        setError(cause instanceof Error ? cause.message : '读取系列图库失败')
      }
    } finally {
      if (token === generation.current && context === activeContext.current) setLoading(false)
    }
  }, [consumerActive, projectId, enabled, request])
  React.useEffect(() => {
    setStyles([]); setError(''); setLoading(false); busy.current = false
    catalogGeneration.current = null; reloadNeeded.current = true
    if (enabled && consumerActive) void load()
    return () => { generation.current++ }
  }, [consumerActive, load, enabled])
  React.useEffect(() => {
    if (!enabled || !consumerActive || !projectId) return
    let checking = false
    const checkHead = async () => {
      if (checking || document.hidden) return
      checking = true
      const token = generation.current
      const context = activeContext.current
      try {
        const head = validateSeriesGalleryHead(await request(projectId, '/gallery/head'))
        if (head.projectId !== projectId) throw new Error('系列图库版本项目不一致')
        if (token === generation.current && context === activeContext.current
          && (reloadNeeded.current || head.generation !== catalogGeneration.current)) {
          await load({ quiet: true })
        }
      } catch (cause) {
        if (token === generation.current && context === activeContext.current) {
          reloadNeeded.current = true
          setError(cause instanceof Error ? cause.message : '检查系列图库更新失败')
        }
      } finally { checking = false }
    }
    const timer = window.setInterval(() => void checkHead(), 15000)
    return () => window.clearInterval(timer)
  }, [consumerActive, enabled, load, projectId, request])
  const mutate = async (style: SharedStyle) => {
    if (!projectId || busy.current) return
    const token = ++generation.current
    const context = activeContext.current
    busy.current = true; setLoading(true); setError('')
    try {
      const result = await request(projectId, '/gallery', 'PUT', { galleryStyleId: style.galleryStyleId,
        action: style.sourceUpdated ? 'accept' : 'take', expectedSourceImageId: style.sourceUpdated ? style.currentImageId : null })
      if (token === generation.current && context === activeContext.current) { apply(result, projectId); await onChange.current() }
    } catch (cause) {
      if (token === generation.current && context === activeContext.current) setError(cause instanceof Error ? cause.message : '接入失败')
    } finally {
      if (token === generation.current && context === activeContext.current) { busy.current = false; setLoading(false) }
    }
  }
  const imageUrl = (imageId: string) => {
    const style = styles.find((entry) => entry.currentImageId === imageId)
    return style?.sharedImageId ? browserApiResourceUrl(
      `/api/projects/${encodeURIComponent(projectId ?? '')}/series-assets/images/${style.sharedImageId}/content`
    ) : ''
  }
  return { projectId, styles, loading, error, load, mutate, imageUrl, setConsumerActive }
}
export type SeriesGalleryState = ReturnType<typeof useSeriesGallery>
