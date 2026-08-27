import * as React from "react"
import * as m from "motion/react-m"

import { cn } from "@/lib/utils"

export type SegmentedFilterOption<T extends string> = {
  label: string
  value: T
}

type SegmentedFilterProps<T extends string> = {
  ariaLabel: string
  className?: string
  onValueChange: (value: T) => void
  options: readonly SegmentedFilterOption<T>[]
  value: T
}

type IndicatorGeometry = {
  left: number
  width: number
}

/**
 * Controlled adaptation of Amicro's MIT-licensed FilterTagPill.
 * It keeps the original spring-sliding active pill while animating only
 * transform and width, so it remains inside the workbench domAnimation bundle.
 */
export function SegmentedFilter<T extends string>({
  ariaLabel,
  className,
  onValueChange,
  options,
  value,
}: SegmentedFilterProps<T>) {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const buttonRefs = React.useRef(new Map<T, HTMLButtonElement>())
  const [indicator, setIndicator] = React.useState<IndicatorGeometry>({ left: 4, width: 0 })

  const measure = React.useCallback(() => {
    const root = rootRef.current
    const activeButton = buttonRefs.current.get(value)
    if (!root || !activeButton) return
    setIndicator({ left: activeButton.offsetLeft, width: activeButton.offsetWidth })
  }, [value])

  React.useLayoutEffect(() => {
    measure()
    const root = rootRef.current
    if (!root || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [measure, options])

  const moveFocus = (currentIndex: number, direction: -1 | 1) => {
    const nextIndex = (currentIndex + direction + options.length) % options.length
    const next = options[nextIndex]
    if (!next) return
    onValueChange(next.value)
    buttonRefs.current.get(next.value)?.focus()
  }

  return (
    <div
      ref={rootRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        "relative inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-2xl border border-white/10 bg-[#181818] p-1 shadow-[0_8px_24px_rgba(0,0,0,0.22),inset_0_1px_0_rgba(255,255,255,0.04)]",
        className,
      )}
    >
      <m.span
        className="pointer-events-none absolute inset-y-1 left-0 rounded-xl bg-[#efefed] shadow-[0_2px_10px_rgba(0,0,0,0.28)]"
        initial={false}
        animate={{ x: indicator.left, width: indicator.width }}
        transition={{ type: "spring", bounce: 0.2, duration: 0.35 }}
        aria-hidden="true"
      />
      {options.map((option, index) => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            ref={(node) => {
              if (node) buttonRefs.current.set(option.value, node)
              else buttonRefs.current.delete(option.value)
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onValueChange(option.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault()
                moveFocus(index, -1)
              } else if (event.key === "ArrowRight") {
                event.preventDefault()
                moveFocus(index, 1)
              } else if (event.key === "Home") {
                event.preventDefault()
                const first = options[0]
                if (first) {
                  onValueChange(first.value)
                  buttonRefs.current.get(first.value)?.focus()
                }
              } else if (event.key === "End") {
                event.preventDefault()
                const last = options.at(-1)
                if (last) {
                  onValueChange(last.value)
                  buttonRefs.current.get(last.value)?.focus()
                }
              }
            }}
            className={cn(
              "relative z-10 shrink-0 cursor-pointer rounded-xl border-0 bg-transparent px-3 py-1.5 text-xs font-semibold outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:ring-offset-2 focus-visible:ring-offset-[#181818]",
              active ? "font-bold text-[#090909]" : "text-neutral-400 hover:text-white",
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
