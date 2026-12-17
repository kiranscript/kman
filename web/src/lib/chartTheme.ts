import type { CSSProperties } from "react";

/** Recharts styling that follows the dashboard's light/dark tokens (see index.css). */
export const chartTick = { fontSize: 11, fill: "var(--muted-fg)" } as const;

export const chartTooltipProps = {
  contentStyle: {
    background: "var(--card)",
    border: "1px solid var(--border)",
    borderRadius: 8,
    color: "var(--fg)",
    fontSize: 12,
  } satisfies CSSProperties,
  labelStyle: { color: "var(--fg)", fontWeight: 600 } satisfies CSSProperties,
  itemStyle: { color: "var(--fg)" } satisfies CSSProperties,
  cursor: { fill: "var(--muted)", fillOpacity: 0.5 },
} as const;

export const chartColors = {
  primary: "var(--chart-primary)",
  ok: "var(--chart-ok)",
  danger: "var(--chart-danger)",
} as const;
