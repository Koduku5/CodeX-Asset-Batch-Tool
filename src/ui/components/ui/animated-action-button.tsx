import * as React from "react"
import { AnimatePresence } from "motion/react"
import type { HTMLMotionProps } from "motion/react"
import * as m from "motion/react-m"
import type { LucideIcon } from "lucide-react"

import { cn } from "@/lib/utils"

type AnimatedActionButtonProps = Omit<HTMLMotionProps<"button">, "children"> & {
  destructive?: boolean
  icon: LucideIcon
  iconClassName?: string
  hoverIcon?: LucideIcon
  hoverIconClassName?: string
  iconOnly?: boolean
  interaction?: "morph" | "rotate" | "shake"
  label: string
}

/**
 * Amicro button interactions adapted to the workbench LazyMotion boundary.
 * Morph mirrors buttons 4/21; rotate mirrors btn-29 (Reload).
 */
export const AnimatedActionButton = React.forwardRef<HTMLButtonElement, AnimatedActionButtonProps>(
  ({ className, destructive = false, disabled, hoverIcon: HoverIcon, hoverIconClassName, icon: Icon, iconClassName, iconOnly = false, interaction = "morph", label, onBlur, onFocus, onMouseEnter, onMouseLeave, ...props }, ref) => {
    const [isHovered, setIsHovered] = React.useState(false)
    const active = isHovered && !disabled

    const enter = (event: React.MouseEvent<HTMLButtonElement>) => {
      if (!disabled) setIsHovered(true)
      onMouseEnter?.(event)
    }

    const leave = (event: React.MouseEvent<HTMLButtonElement>) => {
      setIsHovered(false)
      onMouseLeave?.(event)
    }

    const focus = (event: React.FocusEvent<HTMLButtonElement>) => {
      if (!disabled) setIsHovered(true)
      onFocus?.(event)
    }

    const blur = (event: React.FocusEvent<HTMLButtonElement>) => {
      setIsHovered(false)
      onBlur?.(event)
    }

    return (
      <m.button
        ref={ref}
        type="button"
        data-slot="button"
        data-variant={destructive ? "destructive" : "outline"}
        data-interaction={interaction}
        disabled={disabled}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onFocus={focus}
        onBlur={blur}
        whileHover={disabled ? undefined : { scale: 1.02 }}
        whileTap={disabled ? undefined : { scale: 0.96 }}
        className={cn(
          "relative inline-flex h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-white/5 bg-white/[0.04] px-6 text-[13px] font-medium tracking-tight text-white outline-none transition-colors duration-150",
          "hover:bg-white/[0.06] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25",
          "disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
          destructive && "text-red-400 hover:text-red-300",
          iconOnly && "size-8 h-8 w-8 px-0",
          className,
        )}
        {...props}
      >
        <span className="relative flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
          {interaction === "rotate" ? (
            <m.span
              animate={{ rotate: active ? 180 : 0 }}
              transition={{ type: "spring", stiffness: 400, damping: 25 }}
              className="absolute inset-0 flex items-center justify-center"
            >
              <Icon className={cn("size-4", iconClassName)} />
            </m.span>
          ) : interaction === "shake" ? (
            <m.span
              animate={active
                ? { y: [0, -2, 0, -2, 0], rotate: [0, -10, 10, -10, 0] }
                : { y: 0, rotate: 0 }}
              transition={{ duration: 0.4 }}
              className="absolute inset-0 flex items-center justify-center"
            >
              <Icon className={cn("size-4", iconClassName)} />
            </m.span>
          ) : (
            <AnimatePresence mode="popLayout" initial={false}>
              {!active ? (
                <m.span
                  key="icon-primary"
                  initial={{ scale: 0.5, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  exit={{ scale: 0.5, opacity: 0 }}
                  transition={{ type: "spring", stiffness: 600, damping: 25 }}
                  className="absolute inset-0 flex items-center justify-center"
                >
                  <Icon className={cn("size-4", iconClassName)} />
                </m.span>
              ) : (
                <m.span
                  key="icon-hover"
                  initial={{ scale: 0.5, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  exit={{ scale: 0.5, opacity: 0 }}
                  transition={{ type: "spring", stiffness: 600, damping: 25 }}
                  className="absolute inset-0 flex items-center justify-center"
                >
                  {HoverIcon ? <HoverIcon className={cn("size-4", hoverIconClassName)} /> : <Icon className={cn("size-4", iconClassName)} />}
                </m.span>
              )}
            </AnimatePresence>
          )}
        </span>
        <span className={iconOnly ? "sr-only" : "ml-2.5 whitespace-nowrap"}>{label}</span>
      </m.button>
    )
  },
)

AnimatedActionButton.displayName = "AnimatedActionButton"
