import * as React from 'react'
import * as m from 'motion/react-m'
import type { LucideIcon } from 'lucide-react'

export function SidebarProjectAction({ label, icon: Icon, onClick, disabled, expanded }: {
  label: string; icon: LucideIcon; onClick: () => void; disabled: boolean; expanded: boolean
}) {
  const [isHovered, setIsHovered] = React.useState(false)
  const active = isHovered && !disabled
  return <m.button type="button" disabled={disabled} onClick={onClick} aria-label={label} title={label}
    onMouseEnter={() => setIsHovered(true)} onMouseLeave={() => setIsHovered(false)}
    onFocus={() => setIsHovered(true)} onBlur={() => setIsHovered(false)}
    whileHover={disabled ? undefined : { scale: 1.02 }} whileTap={disabled ? undefined : { scale: .96 }}
    className="command-sidebar-action">
    <m.span animate={{ rotate: active ? 45 : 0 }} transition={{ type: 'spring', stiffness: 400, damping: 25 }}>
      <Icon className="size-4 shrink-0" />
    </m.span>
    {expanded && <span className="relative h-[18px] min-w-0 overflow-hidden">
      <m.span animate={{ y: active ? -18 : 0 }} transition={{ type: 'spring', stiffness: 400, damping: 25 }} className="flex flex-col">
        <span className="block h-[18px] truncate leading-[18px]">{label}</span>
        <span className="block h-[18px] truncate leading-[18px]" aria-hidden="true">{label}</span>
      </m.span>
    </span>}
  </m.button>
}
