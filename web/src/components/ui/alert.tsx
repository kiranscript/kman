import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../../lib/cn.ts";

export function Alert({
  variant = "info",
  className,
  ...props
}: ComponentPropsWithoutRef<"div"> & {
  variant?: "info" | "danger" | "warn" | "success";
}) {
  const styles = {
    info: "border-[var(--border)] bg-[var(--muted)] text-[var(--fg)]",
    danger: "border-[var(--danger)]/40 bg-[var(--danger-bg)] text-[var(--danger)]",
    warn: "border-[var(--warn)]/40 bg-[var(--warn-bg)] text-[var(--fg)]",
    success: "border-[var(--ok)]/40 bg-[var(--ok-bg)] text-[var(--ok)]",
  };
  return (
    <div
      role={variant === "danger" ? "alert" : undefined}
      className={cn("rounded-lg border px-3.5 py-2.5 text-sm", styles[variant], className)}
      {...props}
    />
  );
}

export function Badge({
  variant = "neutral",
  className,
  ...props
}: ComponentPropsWithoutRef<"span"> & {
  variant?: "neutral" | "accent" | "warn" | "danger" | "success";
}) {
  const styles = {
    neutral: "border-[var(--border)] bg-[var(--muted)] text-[var(--muted-fg)]",
    accent: "border-[var(--accent)]/30 bg-[var(--accent)]/10 text-[var(--accent)]",
    warn: "border-[var(--warn)]/30 bg-[var(--warn-bg)] text-[var(--warn)]",
    danger: "border-[var(--danger)]/30 bg-[var(--danger-bg)] text-[var(--danger)]",
    success: "border-[var(--ok)]/30 bg-[var(--ok-bg)] text-[var(--ok)]",
  };
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium [&>svg]:shrink-0",
        styles[variant],
        className,
      )}
      {...props}
    />
  );
}
