import * as React from "react"
import * as m from "motion/react-m"

import { cn } from "@/lib/utils"

export function AiDecisionPill({
  checked,
  fieldLabel,
  onCheckedChange,
}: {
  checked: boolean
  fieldLabel: string
  onCheckedChange: (checked: boolean) => void
}) {
  const fixedRef = React.useRef<HTMLButtonElement>(null)
  const aiRef = React.useRef<HTMLButtonElement>(null)

  const choose = (nextChecked: boolean) => {
    if (nextChecked !== checked) onCheckedChange(nextChecked)
  }

  return (
    <div
      role="radiogroup"
      aria-label={`“${fieldLabel}”的处理方式`}
      className="relative grid h-8 w-[5.5rem] grid-cols-2 rounded-full border border-border/90 bg-muted/70 p-0.5 shadow-inner"
    >
      <m.span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc(50%_-_2px)] rounded-full bg-foreground shadow-sm"
        initial={false}
        animate={{ x: checked ? "100%" : "0%" }}
        transition={{ type: "spring", stiffness: 420, damping: 32, mass: 0.55 }}
      />
      {([
        { label: "固定", value: false, ref: fixedRef },
        { label: "AI", value: true, ref: aiRef },
      ] as const).map((option) => {
        const selected = option.value === checked
        return (
          <button
            key={option.label}
            ref={option.ref}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={`${fieldLabel}：${option.label}`}
            tabIndex={selected ? 0 : -1}
            className={cn(
              "relative z-10 rounded-full text-[10px] font-semibold outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
              selected ? "text-background" : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => choose(option.value)}
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
              event.preventDefault()
              const nextChecked = event.key === "ArrowRight" || event.key === "End"
              const target = nextChecked ? aiRef.current : fixedRef.current
              if (!target) return
              choose(nextChecked)
              target.focus()
            }}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
