import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { ShowOnceSecretModal } from "../components/ShowOnceSecretModal.tsx";
import { CreateKeyDialog } from "../components/keys/CreateKeyDialog.tsx";
import { KeyRiskBadges, KeyStatusBadge } from "../components/keys/KeyStatusBadges.tsx";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";
import { Input } from "../components/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";
import { useShowOnceSecret } from "../hooks/useShowOnceSecret.ts";
import {
  computeKeyRisks,
  formatMicroUSD,
  formatTimeRemaining,
  getEffectiveKeyStatus,
} from "../lib/policyBuilder.ts";
import { buildKeySnippets, type KeySnippets } from "../lib/snippets.ts";

type CreatedKey = components["schemas"]["CreatedKey"];
type Upstream = components["schemas"]["Upstream"];

interface RevealedKeySecret {
  title: string;
  description: string;
  secret: string;
  snippets: KeySnippets;
}

export function KeysPage() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [upstreamFilter, setUpstreamFilter] = useState<string>("all");
  const [createOpen, setCreateOpen] = useState(false);

  // Strictly component-state secret cleared on close, pagehide, beforeunload, and bfcache.
  const secretModal = useShowOnceSecret<RevealedKeySecret>(null);

  const keysQuery = useQuery({
    queryKey: ["keys"],
    queryFn: () => api.v1.get("/admin/v1/keys", { query: {} }),
  });

  const upstreamsQuery = useQuery({
    queryKey: ["upstreams"],
    queryFn: () => api.v1.get("/admin/v1/upstreams"),
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.v1.get("/admin/v1/settings"),
  });

  const upstreamById = useMemo(() => {
    const map = new Map<string, Upstream>();
    for (const u of upstreamsQuery.data?.upstreams ?? []) {
      map.set(u.id, u);
    }
    return map;
  }, [upstreamsQuery.data]);

  const keys = keysQuery.data?.keys ?? [];
  const upstreams = upstreamsQuery.data?.upstreams ?? [];
  const nowMs = Date.now();

  const enrichedKeys = useMemo(() => {
    return keys.map((key) => {
      const upstream = key.upstream_id ? upstreamById.get(key.upstream_id) : undefined;
      const metered = !upstream || upstream.profile !== "generic";
      const effectiveStatus = getEffectiveKeyStatus(key);
      const risks = computeKeyRisks(key, metered, nowMs);
      return { key, upstream, metered, effectiveStatus, risks };
    });
  }, [keys, upstreamById, nowMs]);

  const filteredKeys = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedKeys.filter(({ key, effectiveStatus }) => {
      if (statusFilter !== "all") {
        if (statusFilter === "active" && effectiveStatus !== "active") return false;
        if (statusFilter === "disabled" && key.status !== "disabled") return false;
        if (statusFilter === "revoked" && key.status !== "revoked") return false;
        if (statusFilter === "expired" && !key.expired) return false;
      }

      if (upstreamFilter !== "all") {
        if (key.upstream_id !== upstreamFilter && key.upstream !== upstreamFilter) {
          return false;
        }
      }

      if (q) {
        const haystack = [
          key.name ?? "",
          key.id,
          key.upstream ?? "",
          key.credential ?? "",
          key.note ?? "",
          ...(key.tags ?? []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });
  }, [enrichedKeys, search, statusFilter, upstreamFilter]);

  const activeCount = enrichedKeys.filter((k) => k.effectiveStatus === "active").length;
  const atRiskCount = enrichedKeys.filter((k) => k.risks.length > 0).length;
  const stoppedCount = enrichedKeys.filter((k) => k.effectiveStatus !== "active").length;

  const handleCreated = (created: CreatedKey, upstream?: Upstream) => {
    const baseURL = created.proxy_url
      ? `${created.proxy_url}${created.sdk_base_path ?? ""}`
      : upstream?.base_url ?? "";

    secretModal.present({
      title: `Virtual key created: ${created.key.name || created.key.id}`,
      description:
        "Copy this virtual key and SDK snippet now. kman keeps only its hash and will never display it again.",
      secret: created.secret,
      snippets: buildKeySnippets({
        secret: created.secret,
        baseURL,
        sdkEnv: created.sdk_env ?? upstream?.sdk_env,
        profile: upstream?.profile,
      }),
    });

    void queryClient.invalidateQueries({ queryKey: ["keys"] });
    void queryClient.invalidateQueries({ queryKey: ["exposure"] });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Virtual Keys</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Manage metered virtual keys, inspect spend and risk status, and tighten per-key
            policies.
          </p>
        </div>

        <Button onClick={() => setCreateOpen(true)} data-testid="open-create-key">
          <Plus className="h-4 w-4" aria-hidden="true" />
          Create virtual key
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Active keys</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{activeCount}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Keys at risk</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{atRiskCount}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Disabled / Expired / Revoked</CardDescription>
            <CardTitle className="text-2xl tabular-nums">{stoppedCount}</CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardHeader className="space-y-4">
          <div className="flex flex-col gap-3 md:flex-row md:items-center">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--muted-fg)]"
                aria-hidden="true"
              />
              <Input
                aria-label="Search virtual keys"
                data-testid="keys-search-input"
                className="pl-9"
                placeholder="Search by name, id, tag, upstream, or credential…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            <div className="flex flex-wrap gap-2">
              <div className="w-40">
                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger aria-label="Filter by status" data-testid="keys-status-filter">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All statuses</SelectItem>
                    <SelectItem value="active">Active</SelectItem>
                    <SelectItem value="disabled">Disabled</SelectItem>
                    <SelectItem value="expired">Expired</SelectItem>
                    <SelectItem value="revoked">Revoked</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="w-48">
                <Select value={upstreamFilter} onValueChange={setUpstreamFilter}>
                  <SelectTrigger aria-label="Filter by upstream" data-testid="keys-upstream-filter">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All upstreams</SelectItem>
                    {upstreams.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
        </CardHeader>

        <CardContent>
          {keysQuery.isError ? (
            <Alert variant="danger">Could not load virtual keys.</Alert>
          ) : keysQuery.isLoading ? (
            <p className="text-sm text-[var(--muted-fg)] py-6 text-center">
              Loading virtual keys…
            </p>
          ) : keys.length === 0 ? (
            <div className="py-10 text-center space-y-3" data-testid="keys-empty-state">
              <KeyRound className="h-8 w-8 mx-auto text-[var(--muted-fg)]" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-medium">No virtual keys yet</p>
                <p className="text-xs text-[var(--muted-fg)]">
                  Create a virtual key so your applications never hold raw upstream credentials.
                </p>
              </div>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                Create virtual key
              </Button>
            </div>
          ) : filteredKeys.length === 0 ? (
            <div className="py-8 text-center space-y-2" data-testid="keys-no-matches">
              <p className="text-sm text-[var(--muted-fg)]">
                No virtual keys match your current search or filters.
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setSearch("");
                  setStatusFilter("all");
                  setUpstreamFilter("all");
                }}
              >
                Clear filters
              </Button>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
              <table className="w-full text-left text-sm" data-testid="keys-table">
                <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase text-[var(--muted-fg)]">
                  <tr>
                    <th className="px-3 py-2.5">Key</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5">Upstream / Credential</th>
                    <th className="px-3 py-2.5 text-right">Today / Month spend</th>
                    <th className="px-3 py-2.5">Expiry</th>
                    <th className="px-3 py-2.5">Risks</th>
                    <th className="px-3 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {filteredKeys.map(({ key, metered, risks }) => (
                    <tr
                      key={key.id}
                      data-testid={`key-row-${key.id}`}
                      className="hover:bg-[var(--muted)]/30 transition-colors"
                    >
                      <td className="px-3 py-3 align-top">
                        <div className="space-y-1">
                          <Link
                            to={`/keys/${key.id}`}
                            className="font-semibold text-[var(--fg)] hover:text-[var(--accent)] hover:underline"
                          >
                            {key.name || key.id}
                          </Link>
                          <div className="font-mono text-xs text-[var(--muted-fg)]">{key.id}</div>
                          {(key.tags?.length ?? 0) > 0 && (
                            <div className="flex flex-wrap gap-1 pt-0.5">
                              {key.tags.map((tag) => (
                                <Badge key={tag} variant="neutral">
                                  {tag}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </div>
                      </td>

                      <td className="px-3 py-3 align-top">
                        <KeyStatusBadge status={key.status} expired={key.expired} />
                      </td>

                      <td className="px-3 py-3 align-top text-xs">
                        <div className="font-medium text-[var(--fg)]">
                          {key.upstream || "Deleted upstream"}
                        </div>
                        {key.credential && (
                          <div className="text-[var(--muted-fg)]">{key.credential}</div>
                        )}
                      </td>

                      <td className="px-3 py-3 align-top text-right tabular-nums text-xs">
                        {!metered ? (
                          <span className="text-[var(--muted-fg)]">Not metered</span>
                        ) : !key.spend ? (
                          <span className="text-[var(--muted-fg)]">—</span>
                        ) : (
                          <div className="space-y-0.5">
                            <div>
                              <span className="font-medium">
                                {formatMicroUSD(key.spend.today.cost_micro)}
                              </span>
                              {key.spend.today.cap_micro ? (
                                <span className="text-[var(--muted-fg)]">
                                  {" "}
                                  / {formatMicroUSD(key.spend.today.cap_micro)} d
                                </span>
                              ) : (
                                <span className="text-[var(--muted-fg)]"> today</span>
                              )}
                            </div>
                            <div className="text-[var(--muted-fg)]">
                              {formatMicroUSD(key.spend.month.cost_micro)}
                              {key.spend.month.cap_micro
                                ? ` / ${formatMicroUSD(key.spend.month.cap_micro)} mo`
                                : " this mo"}
                            </div>
                          </div>
                        )}
                      </td>

                      <td className="px-3 py-3 align-top text-xs">
                        {key.status === "revoked" ? (
                          <span className="text-[var(--muted-fg)]">Revoked</span>
                        ) : key.expired ? (
                          <span className="text-[var(--danger)] font-medium">
                            Expired {formatTimeRemaining(key.expires_at, nowMs)}
                          </span>
                        ) : (
                          <span>{formatTimeRemaining(key.expires_at, nowMs)}</span>
                        )}
                      </td>

                      <td className="px-3 py-3 align-top">
                        <KeyRiskBadges risks={risks} showProtected={key.status === "active" && !key.expired} />
                      </td>

                      <td className="px-3 py-3 align-top text-right">
                        <Button asChild size="sm" variant="outline">
                          <Link to={`/keys/${key.id}`}>Inspect</Link>
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <CreateKeyDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        upstreams={upstreams}
        settings={settingsQuery.data}
        onCreated={handleCreated}
      />

      <ShowOnceSecretModal
        secret={secretModal.value?.secret ?? null}
        onClear={secretModal.clear}
        title={secretModal.value?.title ?? "Virtual key created"}
        description={secretModal.value?.description}
        secretLabel="Virtual key"
        snippets={secretModal.value?.snippets}
      />
    </div>
  );
}
