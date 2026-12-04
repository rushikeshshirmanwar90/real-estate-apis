"use client";

import { forwardRef } from "react";
import { Button as BaseButton, type ButtonProps as BaseButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface ButtonProps extends Omit<BaseButtonProps, "size"> {
  /** Sizes only change the font size; padding, gap and icons are em-based and follow. */
  size?: "default" | "sm" | "lg" | "icon";
}

/**
 * The portal's button: shadcn's Button with the portal proportions (see .p-btn in
 * app/portal/portal.css) and an opacity state layer for hover and press.
 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ className, size = "default", ...props }, ref) {
  return (
    <BaseButton
      ref={ref}
      className={cn(
        "p-btn state-layer transition-none",
        size === "sm" && "p-btn--sm",
        size === "lg" && "p-btn--lg",
        size === "icon" && "p-btn--icon",
        className
      )}
      {...props}
    />
  );
});
