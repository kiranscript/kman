import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  Globe,
  Hourglass,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";
import { Input } from "../components/ui/input.tsx";

type ExposureFinding = components["schemas"]["ExposureFinding"];

type RuleFilter = "all" | "open_to_every_address" | "never_expires" | "unused";

interface KeyExposureGroup {
  keyId: string;
  name?: string;
  findings: ExposureFinding[];
}

interface FindingPresentation {
  badgeLabel: string;
  badgeVariant: "danger" | "warn" | "neutral";
  description: string;
  actionLabel: string;
  icon: typeof Globe;
}

function formatDateOnly(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toISOString().slice(0, 10);
}

function presentFinding(finding: ExposureFinding): FindingPresentation {
  switch (finding.rule) {
    case "open_to_every_address":
      return {
        badgeLabel: "Open to every address",
        badgeVariant: "danger",
        description:
          "No network (CIDR) or country lock is configured, so anyone holding this key can send proxy requests from any address.",
        actionLabel: "Lock to addresses",
        icon: Globe,
      };
    case "never_expires": {
      const pastMaxLifetime = finding.message.toLowerCase().includes("maximum key lifetime");
      if (pastMaxLifetime) {
        return {
          badgeLabel: "Never expires (past max lifetime)",
          badgeVariant: "danger",
          description:
            "This key has no expiration date and is already older than the maximum key lifetime, so an expiry can no longer be set. Revoke it and create a replacement.",
          actionLabel: "Revoke key",
          icon: Hourglass,
        };
      }
      return {
        badgeLabel: "Never expires",
        badgeVariant: "warn",
        description:
          "This key has no expiration date. Set an expiry window in key details to bound its lifetime.",
        actionLabel: "Set expiry",
        icon: Hourglass,
      };
    }
    case "unused":
      return {
        badgeLabel: "Unused 30+ days",
        badgeVariant: "warn",
        description: finding.last_used_at
          ? `Last forwarded a request on ${formatDateOnly(finding.last_used_at)} (30+ days ago). Disable or revoke it if it is no longer needed.`
          : "Has never forwarded a request in the last 30+ days. Disable or revoke it if it is no longer needed.",
        actionLabel: "Disable or revoke",
        icon: Clock,
      };
    default:
      return {
        badgeLabel: finding.rule,
        badgeVariant: "neutral",
        description: "Review this key's policy and lifecycle settings.",
        actionLabel: "Review key",
        icon: AlertTriangle,
      };
  }
}

export function ExposurePage() {
  const { api } = useAuth();
  const [search, setSearch] = useState("");
  const [ruleFilter, setRuleFilter] = useState<RuleFilter>("all");

  const exposureQuery = useQuery({
    queryKey: ["exposure"],
    queryFn: () => api.v1.get("/admin/v1/exposure"),
  });

  const data = exposureQuery.data;
  const findings = data?.findings ?? [];
  const keysChecked = data?.keys_checked ?? 0;

  const counts = useMemo(() => {
    let open = 0;
    let neverExpires = 0;
    let unused = 0;
    const keySet = new Set<string>();
    for (const f of findings) {
      keySet.add(f.key_id);
      if (f.rule === "open_to_every_address") open++;
      else if (f.rule === "never_expires") neverExpires++;
      else if (f.rule === "unused") unused++;
    }
    return {
      total: findings.length,
      affectedKeys: keySet.size,
      open,
      neverExpires,
      unused,
    };
  }, [findings]);

  const grouped = useMemo<KeyExposureGroup[]>(() => {
    const q = search.trim().toLowerCase();
    const groups = new Map<string, KeyExposureGroup>();
    for (const f of findings) {
      if (ruleFilter !== "all" && f.rule !== ruleFilter) {
        continue;
      }
      if (q) {
        const hay = `${f.name ?? ""} ${f.key_id}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      let existing = groups.get(f.key_id);
      if (!existing) {
        existing = { keyId: f.key_id, name: f.name, findings: [] };
        groups.set(f.key_id, existing);
      }
      existing.findings.push(f);
    }
    return Array.from(groups.values());
  }, [findings, ruleFilter, search]);

  const filterButtons: Array<{ id: RuleFilter; label: string; count: number }> = [
    { id: "all", label: "All findings", count: counts.total },
    { id: "open_to_every_address", label: "Open to every address", count: counts.open },
    { id: "never_expires", label: "Never expires", count: counts.neverExpires },
    { id: "unused", label: "Unused 30+ days", count: counts.unused },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Exposure Report</h1>
        <p className="text-sm text-[var(--muted-fg)]">
          Working virtual keys that are open to every address, never expire, or have sat unused for
          30+ days. Disabled, revoked, expired, and canary keys are excluded.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Working keys checked</CardDescription>
            <CardTitle className="text-2xl tabular-nums" data-testid="exposure-keys-checked">
              {keysChecked}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Exposure findings</CardDescription>
            <CardTitle className="text-2xl tabular-nums" data-testid="exposure-findings-count">
              {counts.total}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Affected virtual keys</CardDescription>
            <CardTitle className="text-2xl tabular-nums" data-testid="exposure-affected-keys">
              {counts.affectedKeys}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardHeader className="space-y-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="flex flex-wrap gap-1.5">
              {filterButtons.map((btn) => (
                <Button
                  key={btn.id}
                  type="button"
                  size="sm"
                  variant={ruleFilter === btn.id ? "primary" : "outline"}
                  data-testid={`exposure-filter-${btn.id}`}
                  onClick={() => setRuleFilter(btn.id)}
                >
                  <span>{btn.label}</span>
                  <span className="tabular-nums opacity-80">({btn.count})</span>
                </Button>
              ))}
            </div>

            <div className="relative w-full md:w-72">
              <Search
                className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--muted-fg)]"
                aria-hidden="true"
              />
              <Input
                aria-label="Search exposed keys"
                data-testid="exposure-search-input"
                className="pl-9"
                placeholder="Filter by key name or ID…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {exposureQuery.isError ? (
            <Alert variant="danger">Could not load the exposure report.</Alert>
          ) : exposureQuery.isLoading ? (
            <p className="py-6 text-center text-sm text-[var(--muted-fg)]">
              Scanning active virtual keys…
            </p>
          ) : findings.length === 0 ? (
            <div className="py-10 text-center space-y-2" data-testid="exposure-clean-state">
              <ShieldCheck className="mx-auto h-8 w-8 text-[var(--ok)]" aria-hidden="true" />
              <p className="text-sm font-semibold">No key exposure findings</p>
              <p className="text-xs text-[var(--muted-fg)]">
                {keysChecked > 0
                  ? `All ${keysChecked} working virtual ${keysChecked === 1 ? "key passes" : "keys pass"} address-lock, expiry, and recent-activity checks.`
                  : "No active virtual keys are currently eligible for exposure checks."}
              </p>
            </div>
          ) : grouped.length === 0 ? (
            <div className="py-8 text-center space-y-2" data-testid="exposure-no-matches">
              <p className="text-sm text-[var(--muted-fg)]">
                No exposure findings match your current filter.
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setSearch("");
                  setRuleFilter("all");
                }}
              >
                Clear filters
              </Button>
            </div>
          ) : (
            <div className="space-y-4" data-testid="exposure-findings-list">
              {grouped.map((group) => (
                <div
                  key={group.keyId}
                  data-testid={`exposure-key-${group.keyId}`}
                  className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 space-y-3"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-[var(--border)] pb-3">
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          to={`/keys/${group.keyId}`}
                          className="text-base font-semibold text-[var(--fg)] hover:text-[var(--accent)] hover:underline"
                        >
                          {group.name || group.keyId}
                        </Link>
                        <Badge variant="neutral">
                          {group.findings.length}{" "}
                          {group.findings.length === 1 ? "finding" : "findings"}
                        </Badge>
                      </div>
                      <div className="font-mono text-xs text-[var(--muted-fg)]">
                        {group.keyId}
                      </div>
                    </div>

                    <Button asChild size="sm" variant="outline">
                      <Link to={`/keys/${group.keyId}`}>
                        <span>Open key controls</span>
                        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                      </Link>
                    </Button>
                  </div>

                  <div className="space-y-2.5">
                    {group.findings.map((finding) => {
                      const pres = presentFinding(finding);
                      const Icon = pres.icon;
                      return (
                        <div
                          key={`${finding.key_id}::${finding.rule}`}
                          data-testid={`exposure-finding-${finding.key_id}-${finding.rule}`}
                          className="flex flex-col gap-3 rounded-md border border-[var(--border)] bg-[var(--muted)]/30 p-3 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <Icon
                                className="h-4 w-4 text-[var(--muted-fg)] shrink-0"
                                aria-hidden="true"
                              />
                              <Badge variant={pres.badgeVariant}>{pres.badgeLabel}</Badge>
                              {finding.last_used_at && (
                                <span className="text-xs text-[var(--muted-fg)]">
                                  Last used {formatDateOnly(finding.last_used_at)}
                                </span>
                              )}
                            </div>
                            <p className="text-sm text-[var(--fg)]">{pres.description}</p>
                          </div>

                          <Button asChild size="sm" className="shrink-0">
                            <Link to={`/keys/${finding.key_id}`}>
                              <span>{pres.actionLabel}</span>
                              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                            </Link>
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
