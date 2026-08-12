import * as React from "react"
import { createPortal } from "react-dom"

type MenuPoint = Readonly<{ x: number; y: number }>

type WorkbenchStageContextMenuProps = {
  anchorRef: React.RefObject<HTMLButtonElement | null>
  onClose: () => void
  onRegisterExternalWorkbook: () => void
  point: MenuPoint | null
}

const VIEWPORT_MARGIN = 8
const MENU_WIDTH = 192
const MENU_HEIGHT = 44

const fitViewport = (value: number, size: number, viewportSize: number) => (
  Math.max(VIEWPORT_MARGIN, Math.min(value, viewportSize - size - VIEWPORT_MARGIN))
)

/** Portal menu that cannot be clipped by the pipeline card or scrolling workspace. */
export function WorkbenchStageContextMenu({
  anchorRef,
  onClose,
  onRegisterExternalWorkbook,
  point,
}: WorkbenchStageContextMenuProps) {
  const menuRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!point) return
    const closeFromOutside = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (!menuRef.current?.contains(target) && !anchorRef.current?.contains(target)) onClose()
    }
    const closeFromKeyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      onClose()
      anchorRef.current?.focus()
    }
    window.addEventListener("pointerdown", closeFromOutside)
    window.addEventListener("keydown", closeFromKeyboard)
    return () => {
      window.removeEventListener("pointerdown", closeFromOutside)
      window.removeEventListener("keydown", closeFromKeyboard)
    }
  }, [anchorRef, onClose, point])

  React.useEffect(() => {
    if (point) menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
  }, [point])

  if (!point || typeof document === "undefined") return null
  const left = fitViewport(point.x, MENU_WIDTH, window.innerWidth)
  const top = fitViewport(point.y, MENU_HEIGHT, window.innerHeight)

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label="Excel 制表操作"
      className="fixed z-[100] min-w-48 rounded-lg border bg-popover p-1 text-popover-foreground shadow-overlay"
      style={{ left, top }}
      onBlur={(event) => {
        const next = event.relatedTarget
        if (!(next instanceof Node) || (!event.currentTarget.contains(next) && !anchorRef.current?.contains(next))) onClose()
      }}
    >
      <button
        type="button"
        role="menuitem"
        className="w-full rounded-md px-3 py-2 text-left text-xs font-medium hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
        onClick={() => {
          onClose()
          onRegisterExternalWorkbook()
        }}
      >
        注册为出图队列…
      </button>
    </div>,
    document.body,
  )
}
