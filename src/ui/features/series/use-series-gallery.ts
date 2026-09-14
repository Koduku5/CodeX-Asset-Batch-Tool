import * as React from 'react'
import type { GalleryStyle } from '@/features/gallery/gallery-style-types'
import { controlAdapter } from '@/services/application-adapters'
import { browserApiResourceUrl } from '@/services/browser-api-fetch.mjs'
import { validateSeriesStyleCatalog } from '@/services/gallery-style-contract.mjs'

export type SharedStyle = GalleryStyle & { localStyleId: string | null; localImageId: string | null;
  sharedImageId: string | null; sourceUpdated: boolean; waiting: boolean; owned: boolean; entityName: string;
  usedSeasons?: readonly { projectId: string; seasonNumber: number }[] }
type Catalog = { version: number; projectId: string; styles: SharedStyle[] }
type Request = (projectId: string, path: string, method?: string, body?: object) => Promise<unknown>
const requestSeries: Request = (projectId, path, method, body) => controlAdapter.seriesRequest(projectId, path, method, body)

export function useSeriesGallery({ projectId, enabled, onChanged, request = requestSeries }: {
  projectId: string | null; enabled: boolean; onChanged: () => Promise<void>; request?: Request
}) {
  const [styles, setStyles] = React.useState<SharedStyle[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const generation = React.useRef(0)
  const onChange = React.useRef(onChanged); onChange.current = onChanged
  const busy = React.useRef(false)
  const apply = (value: unknown, id: string) => {
    const catalog = validateSeriesStyleCatalog(value) as Catalog
    if (catalog.projectId !== id) throw new Error('系列图库响应项目不一致')
    setStyles(catalog.styles)
  }
  const load = React.useCallback(async ({ quiet = false } = {}) => {
    if (!projectId || !enabled || busy.current) return
    const token = ++generation.current
    if (!quiet) setLoading(true)
    setError('')
    try { const result = await request(projectId, '/gallery'); if (token === generation.current) apply(result, projectId) }
    catch (cause) { if (token === generation.current) setError(cause instanceof Error ? cause.message : '读取系列图库失败') }
    finally { if (token === generation.current) setLoading(false) }
  }, [projectId, enabled, request])
  React.useEffect(() => {
    setStyles([]); setError(''); setLoading(false); busy.current = false
    if (enabled) void load()
    return () => { generation.current++ }
  }, [load, enabled])
  React.useEffect(() => {
    if (!enabled) return
    const timer = window.setInterval(() => { if (!document.hidden) void load({ quiet: true }) }, 15000)
    return () => window.clearInterval(timer)
  }, [enabled, load])
  const mutate = async (style: SharedStyle) => {
    if (!projectId || busy.current) return
    const token = ++generation.current
    busy.current = true; setLoading(true); setError('')
    try {
      const result = await request(projectId, '/gallery', 'PUT', { galleryStyleId: style.galleryStyleId,
        action: style.sourceUpdated ? 'accept' : 'take', expectedSourceImageId: style.sourceUpdated ? style.currentImageId : null })
      if (token === generation.current) { apply(result, projectId); await onChange.current() }
    } catch (cause) { if (token === generation.current) setError(cause instanceof Error ? cause.message : '接入失败') }
    finally { if (token === generation.current) { busy.current = false; setLoading(false) } }
  }
  const imageUrl = (imageId: string) => {
    const style = styles.find((entry) => entry.currentImageId === imageId)
    return style?.sharedImageId ? browserApiResourceUrl(
      `/api/projects/${encodeURIComponent(projectId ?? '')}/series-assets/images/${style.sharedImageId}/content`
    ) : ''
  }
  return { projectId, styles, loading, error, load, mutate, imageUrl }
}
export type SeriesGalleryState = ReturnType<typeof useSeriesGallery>
