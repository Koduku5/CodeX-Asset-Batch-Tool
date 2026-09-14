import * as React from "react"

import { cn } from "@/lib/utils"
import {
  initialProgressiveImageState,
  reduceProgressiveImageState,
} from "./gallery-progressive-image-state.mjs"

const revealAfterDecode = async (
  image: HTMLImageElement,
  ready: () => void,
  failed: () => void,
) => {
  try {
    await image.decode()
    ready()
  } catch {
    failed()
  }
}

export function GalleryProgressiveImage({
  imageId,
  alt,
  thumbnailUrl,
  previewUrl,
  originalUrl,
  onThumbnailReady,
}: {
  imageId: string
  alt: string
  thumbnailUrl: string
  previewUrl: string
  originalUrl: string
  onThumbnailReady?: () => void
}) {
  const [state, dispatch] = React.useReducer(
    reduceProgressiveImageState,
    imageId,
    initialProgressiveImageState,
  )
  const thumbnailReported = React.useRef(false)

  return <div className="relative size-full">
    <img
      src={thumbnailUrl}
      alt={state.stage === "thumbnail" ? alt : ""}
      aria-hidden={state.stage !== "thumbnail"}
      loading="eager"
      decoding="async"
      className={cn(
        "absolute inset-0 size-full object-contain drop-shadow-2xl",
        state.stage === "thumbnail" ? "opacity-100" : "opacity-0",
      )}
      onLoad={(event) => void revealAfterDecode(event.currentTarget, () => {
        if (thumbnailReported.current) return
        thumbnailReported.current = true
        onThumbnailReady?.()
      }, () => {})}
    />
    <img
      src={previewUrl}
      alt={state.stage === "preview" ? alt : ""}
      aria-hidden={state.stage !== "preview"}
      loading="eager"
      decoding="async"
      className={cn(
        "absolute inset-0 size-full object-contain drop-shadow-2xl transition-opacity duration-150",
        state.stage === "preview" ? "opacity-100" : "opacity-0",
      )}
      onLoad={(event) => void revealAfterDecode(event.currentTarget, () => dispatch({
        type: "preview-ready", imageId,
      }), () => dispatch({
        type: "preview-failed", imageId, message: "1600 像素预览解码失败",
      }))}
      onError={() => dispatch({
        type: "preview-failed", imageId, message: "1600 像素预览读取失败",
      })}
    />
    {state.originalRequested && <img
      src={originalUrl}
      alt={state.stage === "original" ? alt : ""}
      aria-hidden={state.stage !== "original"}
      loading="eager"
      decoding="async"
      className={cn(
        "absolute inset-0 size-full object-contain drop-shadow-2xl transition-opacity duration-150",
        state.stage === "original" ? "opacity-100" : "opacity-0",
      )}
      onLoad={(event) => void revealAfterDecode(event.currentTarget, () => dispatch({
        type: "original-ready", imageId,
      }), () => dispatch({
        type: "original-failed", imageId, message: "原图解码失败",
      }))}
      onError={() => dispatch({
        type: "original-failed", imageId, message: "原图读取失败",
      })}
    />}
    {state.previewError && state.stage === "thumbnail" && (
      <p role="status" className="absolute right-3 bottom-3 rounded bg-black/75 px-2 py-1 text-[10px] text-amber-200">
        {state.previewError}，正在尝试原图
      </p>
    )}
    {state.originalError && (
      <p role="alert" className="absolute right-3 bottom-3 rounded bg-black/80 px-2 py-1 text-[10px] text-red-200">
        {state.originalError}，当前仍显示{state.stage === "preview" ? "1600 像素预览" : "缩略图"}
      </p>
    )}
  </div>
}
