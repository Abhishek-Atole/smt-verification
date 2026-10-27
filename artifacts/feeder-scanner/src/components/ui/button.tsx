// @ts-nocheck
import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[10px] text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
           "bg-primary text-primary-foreground border border-primary-border hover:bg-primary/90",
        destructive:
          "bg-destructive text-destructive-foreground border-destructive-border hover:bg-destructive/90",
        outline:
          "bg-card text-foreground border border-input hover:bg-muted/60",
        // Was byte-identical to `outline` above, so the two variants were
        // indistinguishable and any intent behind `secondary` was lost. This is
        // the shadcn meaning: a filled, lower-emphasis button on the muted
        // surface. The ~15 call sites using it will look different.
        secondary:
          "bg-secondary text-secondary-foreground border border-transparent hover:bg-secondary/80",
        ghost: "border border-transparent hover:bg-accent hover:text-accent-foreground",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        // pointer-coarse: a mouse keeps the app's existing density, a touch
        // device gets the 44px minimum. Keyed on pointer type rather than
        // viewport width because the shop-floor tablet is ~1024px wide — a
        // `md:` rule would shrink its controls instead, which is backwards.
        default: "min-h-9 pointer-coarse:min-h-11 px-4 py-2",
        sm: "min-h-8 pointer-coarse:min-h-11 rounded-lg px-3 text-xs font-medium",
        lg: "min-h-11 pointer-coarse:min-h-12 rounded-[10px] px-8",
        icon: "h-9 w-9 pointer-coarse:h-11 pointer-coarse:w-11",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
