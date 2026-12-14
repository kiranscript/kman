import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RotateCcw, Search, ShieldAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import {
  canaryStateBadgeVariant,
  CreateCanaryDialog,
  formatDateTime,
  formatOriginParts,
  InspectCanaryDialog,
  ResetCanaryDialog,
  type Canary,
  type Incident,
} from "../components/CanaryDialogs.tsx";
import { ShowOnceSecretModal } from "../components/ShowOnceSecretModal.tsx";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";
import { Input } from "../components/ui/input.tsx";
import { useShowOnceSecret } from "../hooks/useShowOnceSecret.ts";
import { buildKeySnippets } from "../lib/snippets.ts";

interface RevealedCanarySecret {
  secret: string;
  snippet: string;
  format: string;
  planted: string;
  name?: string;
  baseURL: string;
  varName: string;
}

const STATE_RANK: Record<string, number> = {
  fired: 0,
  armed: 1,
  revoked: 2,
};

type StateFilter = "all" | "fired" | "armed" | "revoked";

export function CanariesPage() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [search, setSearch] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [resettingId, setResettingId] = useState<string | null>(null);

  const secretModal = useShowOnceSecret<RevealedCanarySecret>(null);

  const canariesQuery = useQuery({
    queryKey: ["canaries"],
    queryFn: () => api.v1.get("/admin/v1/canaries"),
  });

  const incidentsQuery = useQuery({
    queryKey: ["incidents", "canary-links"],
    queryFn: () => api.v1.get("/admin/v1/incidents", { query: { limit: 200 } }),
  });

  const incidentByKey = useMemo(() => {
    const map = new Map<string, Incident>();
    for (const inc of incidentsQuery.data?.incidents ?? []) {
      const existing = map.get(inc.key_id);
      if (!existing || (existing.state === "resolved" && inc.state !== "resolved")) {
        map.set(inc.key_id, inc);
      }
    }
    return map;
  }, [incidentsQuery.data]);

  const sortedCanaries = useMemo(() => {
    const list = [...(canariesQuery.data?.canaries ?? [])];
    list.sort((a, b) => {
      const rankDiff = (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9);
      if (rankDiff !== 0) return rankDiff;
      const aLabel = a.name || a.planted;
      const bLabel = b.name || b.planted;
      const labelDiff = aLabel.localeCompare(bLabel);
      if (labelDiff !== 0) return labelDiff;
      return a.id.localeCompare(b.id);
    });
    return list;
  }, [canariesQuery.data]);

  const counts = useMemo(() => {
    let armed = 0;
    let fired = 0;
    let revoked = 0;
    for (const c of sortedCanaries) {
      if (c.state === "fired") fired++;
      else if (c.state === "armed") armed++;
      else if (c.state === "revoked") revoked++;
    }
    return { total: sortedCanaries.length, armed, fired, revoked };
  }, [sortedCanaries]);

  const filteredCanaries = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortedCanaries.filter((c) => {
      if (stateFilter !== "all" && c.state !== stateFilter) return false;
      if (!q) return true;
      const haystack = [
        c.id,
        c.name ?? "",
        c.planted,
        ...c.tags,
        ...c.ignore,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [sortedCanaries, stateFilter, search]);

  const inspectingCanary: Canary | null = useMemo(
    () => sortedCanaries.find((c) => c.id === inspectingId) ?? null,
    [sortedCanaries, inspectingId],
  );

  const resettingCanary: Canary | null = useMemo(
    () => sortedCanaries.find((c) => c.id === resettingId) ?? null,
    [sortedCanaries, resettingId],
  );

  const handleCreate = async (req: components["schemas"]["CreateCanaryRequest"]) => {
    const created = await api.v1.post("/admin/v1/canaries", { body: req });
    setCreateOpen(false);
    await queryClient.invalidateQueries({ queryKey: ["canaries"] });
    secretModal.present({
      secret: created.secret,
      snippet: created.snippet,
      format: created.format,
      planted: created.canary.planted,
      name: created.canary.name,
      baseURL: req.base_url ?? "",
      varName: req.var ?? "OPENAI_API_KEY",
    });
  };

  const handleUpdate = async (
    id: string,
    body: components["schemas"]["CanaryUpdate"],
  ): Promise<Canary> => {
    const updated = await api.v1.patch("/admin/v1/canaries/{id}", {
      path: { id },
      body,
    });
    await queryClient.invalidateQueries({ queryKey: ["canaries"] });
    return updated;
  };

  const handleReset = async (id: string) => {
    await api.v1.post("/admin/v1/canaries/{id}/reset", {
      path: { id },
    });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["canaries"] }),
      queryClient.invalidateQueries({ queryKey: ["incidents"] }),
    ]);
  };

  const handleRevoke = async (id: string) => {
    await api.v1.post("/admin/v1/keys/{id}/revoke", {
      path: { id },
      body: {},
    });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["canaries"] }),
      queryClient.invalidateQueries({ queryKey: ["incidents"] }),
    ]);
  };

  const modalSnippets = useMemo(() => {
    const val = secretModal.value;
    if (!val) return undefined;
    const profile = val.varName.startsWith("ANTHROPIC") ? "anthropic" : "openai";
    const built = buildKeySnippets({
      secret: val.secret,
      baseURL: val.baseURL,
      sdkEnv: val.varName,
      profile,
    });
    return {
      ...built,
      envLines: val.snippet,
    };
  }, [secretModal.value]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Canary Keys</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Canary keys with no real credential. Any use forwards nothing and raises a critical
            alert naming where it was planted.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          New canary
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Armed</CardDescription>
            <CardTitle className="text-2xl" data-testid="canaries-armed-count">
              {counts.armed}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Fired</CardDescription>
            <CardTitle className="text-2xl text-[var(--danger)]" data-testid="canaries-fired-count">
              {counts.fired}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Revoked</CardDescription>
            <CardTitle className="text-2xl" data-testid="canaries-revoked-count">
              {counts.revoked}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {canariesQuery.isError && (
        <Alert variant="danger">
          Could not load canary keys. Please retry or check your session.
        </Alert>
      )}

      <Card>
        <CardHeader className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by canary state">
              {(
                [
                  ["all", `All (${counts.total})`],
                  ["fired", `Fired (${counts.fired})`],
                  ["armed", `Armed (${counts.armed})`],
                  ["revoked", `Revoked (${counts.revoked})`],
                ] as const
              ).map(([value, label]) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={stateFilter === value ? "primary" : "outline"}
                  onClick={() => setStateFilter(value)}
                >
                  {label}
                </Button>
              ))}
            </div>

            <div className="relative w-full sm:w-72">
              <Search
                className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-[var(--muted-fg)]"
                aria-hidden="true"
              />
              <Input
                aria-label="Search canaries"
                placeholder="Search name, planted, tag, ID…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8"
              />
            </div>
          </div>
        </CardHeader>

        <CardContent>
          {canariesQuery.isLoading ? (
            <p className="py-6 text-sm text-[var(--muted-fg)]">Loading canary keys…</p>
          ) : sortedCanaries.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border)] p-6 text-center space-y-3">
              <ShieldAlert className="mx-auto h-8 w-8 text-[var(--accent)]" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-semibold">No canary keys planted yet</p>
                <p className="text-xs text-[var(--muted-fg)] max-w-md mx-auto">
                  Plant a canary where a leak would find it: a repository&apos;s .env file, a wiki
                  page, or a CI secret. It looks like any other virtual key.
                </p>
              </div>
              <Button onClick={() => setCreateOpen(true)}>Plant a canary</Button>
            </div>
          ) : filteredCanaries.length === 0 ? (
            <p className="py-6 text-sm text-[var(--muted-fg)]">
              No canary keys match the current filter.
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {filteredCanaries.map((c) => {
                const incident = incidentByKey.get(c.id);
                const originParts = formatOriginParts(c.last_use);
                const isUnnamed = !c.name;

                return (
                  <li
                    key={c.id}
                    data-testid={`canary-row-${c.id}`}
                    className="py-4 first:pt-1 last:pb-1 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-sm break-words">
                            {c.name || c.planted}
                          </span>
                          <Badge variant={canaryStateBadgeVariant(c.state)}>{c.state}</Badge>
                          {isUnnamed && (
                            <Badge variant="neutral">Unnamed</Badge>
                          )}
                          <code className="text-xs font-mono text-[var(--muted-fg)]">
                            {c.id}
                          </code>
                        </div>

                        {c.name && (
                          <p className="text-xs text-[var(--muted-fg)]">
                            Planted at <span className="font-medium text-[var(--fg)]">{c.planted}</span>
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {incident && (c.state === "fired" || incident.state !== "resolved") && (
                          <Button asChild variant="outline" size="sm">
                            <Link to={`/incidents/${incident.id}`}>
                              Incident #{incident.id} ({incident.state})
                            </Link>
                          </Button>
                        )}
                        {c.state === "fired" && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => setResettingId(c.id)}
                          >
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                            Reset to armed
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => setInspectingId(c.id)}
                        >
                          Inspect / Edit
                        </Button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[var(--muted-fg)]">
                      <span>
                        {c.last_fired_at ? (
                          <>
                            Last fired{" "}
                            <span className="text-[var(--fg)] font-medium" title={c.last_fired_at}>
                              {formatDateTime(c.last_fired_at)}
                            </span>{" "}
                            · {c.fires} {c.fires === 1 ? "use" : "uses"}
                          </>
                        ) : (
                          "Never used"
                        )}
                      </span>

                      {(originParts.length > 0 || c.last_use?.address_withheld) && (
                        <span>
                          Last origin:{" "}
                          <span className="text-[var(--fg)] font-medium">
                            {originParts.length > 0 ? originParts.join(" · ") : "Unknown location"}
                          </span>
                          {c.last_use?.address_withheld && (
                            <>
                              {" · "}
                              <span>
                                Address withheld (
                                <Link to="/settings" className="underline text-[var(--accent)]">
                                  Settings
                                </Link>
                                )
                              </span>
                            </>
                          )}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="text-[var(--muted-fg)]">Tags:</span>
                      {c.tags.length > 0 ? (
                        c.tags.map((tag) => (
                          <Badge key={tag} variant="accent">
                            {tag}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-[var(--muted-fg)]">None</span>
                      )}

                      <span className="text-[var(--muted-fg)] ml-2">Ignore list:</span>
                      {c.ignore.length > 0 ? (
                        c.ignore.map((entry) => (
                          <Badge key={entry} variant="neutral" className="font-mono">
                            {entry}
                          </Badge>
                        ))
                      ) : (
                        <span className="text-[var(--muted-fg)]">None</span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <CreateCanaryDialog
        open={createOpen}
        defaultProxyURL={canariesQuery.data?.proxy_url}
        onClose={() => setCreateOpen(false)}
        onSubmit={handleCreate}
      />

      <InspectCanaryDialog
        canary={inspectingCanary}
        incident={inspectingCanary ? incidentByKey.get(inspectingCanary.id) : undefined}
        onClose={() => setInspectingId(null)}
        onUpdate={handleUpdate}
        onRequestReset={(c) => {
          setInspectingId(null);
          setResettingId(c.id);
        }}
        onRevoke={handleRevoke}
      />

      <ResetCanaryDialog
        canary={resettingCanary}
        incident={resettingCanary ? incidentByKey.get(resettingCanary.id) : undefined}
        onClose={() => setResettingId(null)}
        onConfirm={handleReset}
      />

      <ShowOnceSecretModal
        secret={secretModal.value?.secret ?? null}
        onClear={secretModal.clear}
        title={
          secretModal.value?.name
            ? `Plant canary: ${secretModal.value.name}`
            : "Plant canary"
        }
        description={
          secretModal.value
            ? `Plant this canary at "${secretModal.value.planted}". Switch to the Env tab below for your ${secretModal.value.format} planting snippet, or copy the canary secret directly.`
            : undefined
        }
        secretLabel="Canary secret"
        snippets={modalSnippets}
      />
    </div>
  );
}
