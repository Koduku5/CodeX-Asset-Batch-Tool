export const missingImageLabel = (source: 'source' | 'local') =>
  source === 'source' ? '前一季主图不存在' : '本季主图不存在'

export function GalleryMissingImage({ source }: { source: 'source' | 'local' }) {
  return <div role="img" aria-label={missingImageLabel(source)}
    className="grid h-40 w-full place-items-center bg-black px-2 text-center text-xs text-white">
    {missingImageLabel(source)}
  </div>
}
