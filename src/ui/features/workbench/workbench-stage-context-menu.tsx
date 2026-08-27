import * as React from "react"
import { createPortal } from "react-dom"
import { FileSpreadsheet } from "lucide-react"

type MenuPoint = Readonly<{ x: number; y: number }>

type WorkbenchStageContextMenuProps = {
  anchorRef: React.RefObject<HTMLButtonElement | null>
  triggerRef: React.RefObject<HTMLButtonElement | null>
  onClose: () => void
  onRegisterExternalWorkbook: () => void
  point: MenuPoint | null
}

const VIEWPORT_MARGIN = 8
const MENU_WIDTH = 252
const MENU_HEIGHT = 62

const fitViewport = (value: number, size: number, viewportSize: number) => (
  Math.max(VIEWPORT_MARGIN, Math.min(value, viewportSize - size - VIEWPORT_MARGIN))
)

/** Portal menu that cannot be clipped by the pipeline card or scrolling workspace. */
export function WorkbenchStageContextMenu({
  anchorRef,
  triggerRef,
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
      if (!menuRef.current?.contains(target) && !anchorRef.current?.contains(target) && !triggerRef.current?.contains(target)) onClose()
    }
    const closeFromKeyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      onClose()
      triggerRef.current?.focus()
    }
    window.addEventListener("pointerdown", closeFromOutside)
    window.addEventListener("keydown", closeFromKeyboard)
    return () => {
      window.removeEventListener("pointerdown", closeFromOutside)
      window.removeEventListener("keydown", closeFromKeyboard)
    }
  }, [anchorRef, onClose, point, triggerRef])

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
      className="command-excel-flyout fixed z-[100] flex min-w-[252px] items-center gap-2"
      style={{ left, top }}
      onBlur={(event) => {
        const next = event.relatedTarget
        if (!(next instanceof Node) || (!event.currentTarget.contains(next) && !anchorRef.current?.contains(next) && !triggerRef.current?.contains(next))) onClose()
      }}
    >
      <span className="command-excel-flyout-copy"><FileSpreadsheet aria-hidden="true" /><span><small>外部资产表</small><strong>Excel 制表注册</strong></span></span>
      <button
        type="button"
        role="menuitem"
        className="command-excel-flyout-action"
        onClick={() => {
          onClose()
          onRegisterExternalWorkbook()
        }}
      >
        注册 / 更新
      </button>
    </div>,
    document.body,
  )
}
