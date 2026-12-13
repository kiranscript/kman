import type { components } from "../../api/types.ts";
import {
  formatMicroUSD,
  formatTimeRemaining,
  parsePolicyToDraft,
  type WirePolicy,
} from "../../lib/policyBuilder.ts";
import { Badge } from "../ui/alert.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card.tsx";

type Key = components["schemas"]["Key"];
type SpendPeriod = components["schemas"]["SpendPeriod"];

function GaugeBar({
  ratio,
  projectedRatio,
  ticks = [],
  tone = "accent",
}: {
  ratio: number;
  projectedRatio?: number;
  ticks?: number[];
  tone?: "accent" | "warn" | "danger" | "ok";
}) {
  const clamped = Math.max(0, Math.min(1, ratio)) * 100;
  const clampedProj =
    projectedRatio !== undefined ? Math.max(0, Math.min(1, projectedRatio)) * 100 : null;

  const fillClass =
    tone === "danger"
      ? "fill-[var(--danger)]"
      : tone === "warn"
        ? "fill-[var(--warn)]"
        : tone === "ok"
          ? "fill-[var(--ok)]"
          : "fill-[var(--accent)]";

  return (
    <svg
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      className="h-2.5 w-full rounded-full bg-[var(--muted)] overflow-hidden"
      aria-hidden="true"
    >
      {clampedProj !== null && clampedProj > clamped && (
        <rect
          x="0"
          y="0"
          width={clampedProj}
          height="8"
          rx="4"
          className="fill-[var(--warn)]/35"
        />
      )}
      {clamped > 0 && (
        <rect x="0" y="0" width={clamped} height="8" rx="4" className={fillClass} />
      )}
      {ticks.map((t, idx) => {
        const x = Math.max(1, Math.min(99, t * 100));
        return (
          <line
            key={`${t}-${idx}`}
            x1={x}
            x2={x}
            y1="0"
            y2="8"
            stroke="currentColor"
            strokeOpacity="0.45"
            strokeWidth="0.8"
          />
        );
      })}
    </svg>
  );
}

function SpendGaugeCard({
  testId,
  title,
  period,
  softBudgetMicro,
  warnPercents,
  metered,
  isMonth,
}: {
  testId: string;
  title: string;
  period?: SpendPeriod;
  softBudgetMicro?: number;
  warnPercents?: number[];
  metered: boolean;
  isMonth?: boolean;
}) {
  if (!metered) {
    return (
      <Card data-testid={testId}>
        <CardHeader className="pb-2">
          <CardDescription>{title}</CardDescription>
          <CardTitle>Not metered</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-xs text-[var(--muted-fg)]">
          <GaugeBar ratio={0} />
          <p>kman does not know request cost for generic upstreams.</p>
        </CardContent>
      </Card>
    );
  }

  if (!period) {
    return (
      <Card data-testid={testId}>
        <CardHeader className="pb-2">
          <CardDescription>{title}</CardDescription>
          <CardTitle>Unknown</CardTitle>
        </CardHeader>
        <CardContent className="text-xs text-[var(--muted-fg)]">
          Metering data is not available.
        </CardContent>
      </Card>
    );
  }

  const capMicro = period.cap_micro ?? 0;
  const budgetMicro = softBudgetMicro ?? 0;
  const limitMicro = capMicro > 0 ? capMicro : budgetMicro;
  const usedMicro = period.cost_micro + period.reserved_micro;
  const ratio = limitMicro > 0 ? usedMicro / limitMicro : 0;

  const warnBase = budgetMicro > 0 ? budgetMicro : capMicro;
  const ticks =
    limitMicro > 0 && warnBase > 0 && warnPercents
      ? warnPercents
          .map((p) => (p / 100) * (warnBase / limitMicro))
          .filter((v) => v > 0 && v < 1)
      : [];

  const projectedMicro = isMonth ? (period.projected_micro ?? 0) : 0;
  const projectedRatio =
    isMonth && limitMicro > 0 && projectedMicro > period.cost_micro
      ? projectedMicro / limitMicro
      : undefined;

  const tone =
    capMicro > 0 && ratio >= 1
      ? "danger"
      : ratio >= 0.8
        ? "warn"
        : "accent";

  const mainValue =
    period.cost_micro === 0 && period.unmetered_requests > 0
      ? "Unknown"
      : formatMicroUSD(period.cost_micro);

  return (
    <Card data-testid={testId}>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <CardDescription>{title}</CardDescription>
          {capMicro > 0 ? (
            <Badge variant={ratio >= 1 ? "danger" : ratio >= 0.8 ? "warn" : "neutral"}>
              {Math.round(ratio * 100)}% of {formatMicroUSD(capMicro)} cap
            </Badge>
          ) : budgetMicro > 0 ? (
            <Badge variant={ratio >= 1 ? "warn" : "neutral"}>
              Soft budget {formatMicroUSD(budgetMicro)}
            </Badge>
          ) : (
            <Badge variant="neutral">No cap</Badge>
          )}
        </div>
        <CardTitle className="text-2xl tabular-nums">{mainValue}</CardTitle>
      </CardHeader>

      <CardContent className="space-y-2 text-xs text-[var(--muted-fg)]">
        <GaugeBar ratio={ratio} projectedRatio={projectedRatio} ticks={ticks} tone={tone} />

        <div className="flex flex-wrap items-center justify-between gap-1">
          <span>
            {period.requests} charged req{period.requests === 1 ? "" : "s"}
            {period.reserved_micro > 0
              ? ` · ${formatMicroUSD(period.reserved_micro)} reserved`
              : ""}
          </span>
          {isMonth && projectedMicro > 0 && (
            <span className="font-medium text-[var(--fg)]" data-testid="monthly-projected-spend">
              Projected: {formatMicroUSD(projectedMicro)}
            </span>
          )}
        </div>

        {isMonth && projectedMicro > period.cost_micro && (
          <p>
            On course for {formatMicroUSD(projectedMicro)} this month at the last 7 days&apos; rate.
          </p>
        )}
        {capMicro === 0 && budgetMicro === 0 && (
          <p>No spend cap set: nothing stops spending if this key leaks.</p>
        )}
        {warnPercents && warnPercents.length > 0 && limitMicro > 0 && (
          <p>
            Warns at {warnPercents.map((p) => `${p}%`).join(", ")} of{" "}
            {budgetMicro > 0 ? "soft budget" : "cap"}.
          </p>
        )}
        {period.unmetered_requests > 0 && (
          <p>
            Plus {period.unmetered_requests} unmetered request
            {period.unmetered_requests === 1 ? "" : "s"} of unknown cost.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

export function KeyGauges({
  keyData,
  metered,
}: {
  keyData: Key;
  metered: boolean;
}) {
  const rawPolicy =
    keyData.policy && typeof keyData.policy === "object" && !Array.isArray(keyData.policy)
      ? (keyData.policy as WirePolicy)
      : {};
  const { draft } = parsePolicyToDraft(rawPolicy);

  const createdMs = Date.parse(keyData.created_at);
  const expiresMs = Date.parse(keyData.expires_at);
  const nowMs = Date.now();
  const totalLifeMs = expiresMs > createdMs ? expiresMs - createdMs : 0;
  const remainingMs = Math.max(0, expiresMs - nowMs);
  const expiryRemainingRatio =
    keyData.status === "revoked" || keyData.expired || totalLifeMs <= 0
      ? 0
      : Math.min(1, remainingMs / totalLifeMs);

  const lockParts: string[] = [];
  if (rawPolicy.allowed_cidrs && rawPolicy.allowed_cidrs.length > 0) {
    lockParts.push(rawPolicy.allowed_cidrs.join(", "));
  }
  if (rawPolicy.allowed_countries && rawPolicy.allowed_countries.length > 0) {
    lockParts.push(`countries ${rawPolicy.allowed_countries.join(", ")}`);
  }
  const lockSummary =
    lockParts.length > 0 ? `Locked to ${lockParts.join(" & ")}` : "Open to any address";

  const expiresSoon =
    keyData.status !== "revoked" &&
    !keyData.expired &&
    expiresMs > nowMs &&
    expiresMs - nowMs < 7 * 86_400_000;

  return (
    <div className="grid gap-4 md:grid-cols-3">
      <SpendGaugeCard
        testId="gauge-daily-spend"
        title="Today's spend"
        period={keyData.spend?.today}
        softBudgetMicro={rawPolicy.daily_budget_micro}
        warnPercents={keyData.spend?.warn_percents}
        metered={metered}
      />

      <SpendGaugeCard
        testId="gauge-monthly-spend"
        title="This month's spend"
        period={keyData.spend?.month}
        softBudgetMicro={rawPolicy.monthly_budget_micro}
        warnPercents={keyData.spend?.warn_percents}
        metered={metered}
        isMonth
      />

      <Card data-testid="gauge-expiry">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardDescription>Key expiry</CardDescription>
            {keyData.status === "revoked" ? (
              <Badge variant="neutral">Revoked</Badge>
            ) : keyData.expired ? (
              <Badge variant="danger">Expired</Badge>
            ) : expiresSoon ? (
              <Badge variant="warn">Expires soon</Badge>
            ) : (
              <Badge variant="success">Valid</Badge>
            )}
          </div>
          <CardTitle className="text-2xl">
            {keyData.status === "revoked"
              ? "Revoked"
              : keyData.expired
                ? `Expired ${formatTimeRemaining(keyData.expires_at, nowMs)}`
                : `Expires ${formatTimeRemaining(keyData.expires_at, nowMs)}`}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-xs text-[var(--muted-fg)]">
          <GaugeBar
            ratio={expiryRemainingRatio}
            tone={
              keyData.expired || keyData.status === "revoked"
                ? "danger"
                : expiresSoon
                  ? "warn"
                  : "ok"
            }
          />
          <p>
            {keyData.status === "revoked"
              ? "A revoked key never works again."
              : `Expires ${new Date(keyData.expires_at).toLocaleString()}.`}
          </p>
          <p className={lockParts.length === 0 && draft.allowedCidrs === "" ? "text-[var(--warn)] font-medium" : ""}>
            {lockSummary}.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
