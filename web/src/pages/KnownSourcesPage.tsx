import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Globe, Info, Plus, Search, Trash2 } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { formatDateTime } from "../components/CanaryDialogs.tsx";
import {
  validateKnownSourceInput,
  type KnownSourceFormErrors,
} from "../components/canarySourceValidation.ts";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";

type KnownSource = components["schemas"]["KnownSource"];
type Key = components["schemas"]["Key"];

type SourceKind = "cidr" | "country" | "asn" | "client";
type ScopeMode = "all" | "install" | "key";

const INSTALL_SCOPE_SENTINEL = "__install__";
const ANY_KEY_SENTINEL = "__any_key__";

const KIND_META: Record<
  SourceKind,
  { label: string; badge: string; placeholder: string; help: string }
> = {
  cidr: {
    label: "CIDR / IP address",
    badge: "CIDR",
    placeholder: "203.0.113.0/24",
    help: "IPv4 (/16–/32) or IPv6 (/32–/128) network or single address. Covers all location rules inside it.",
  },
  country: {
    label: "Country code",
    badge: "Country",
    placeholder: "DE",
    help: "Two capital letters (ISO 3166-1 alpha-2), e.g. DE or US. Covers only new-country alerts.",
  },
  asn: {
    label: "ASN (network operator)",
    badge: "ASN",
    placeholder: "AS3320",
    help: "Autonomous System number from 1 to 4294967295, with or without AS prefix (e.g. 3320 or AS3320).",
  },
  client: {
    label: "Client (program)",
    badge: "Client",
    placeholder: "curl/8",
    help: "Reduced product and major version as recorded by events (e.g. curl/8, openai-python/3). Never none or unknown.",
  },
};

function formatSourceValue(s: KnownSource): string {
  if (s.kind === "asn" && !s.value.toUpperCase().startsWith("AS")) {
    return `AS${s.value}`;
  }
  return s.value;
}

export function KnownSourcesPage() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  // Filter state
  const [scopeMode, setScopeMode] = useState<ScopeMode>("all");
  const [selectedKeyFilter, setSelectedKeyFilter] = useState<string>(ANY_KEY_SENTINEL);
  const [kindFilter, setKindFilter] = useState<"all" | SourceKind>("all");
  const [search, setSearch] = useState("");

  // Add form state
  const [kind, setKind] = useState<SourceKind>("cidr");
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");
  const [scopeChoice, setScopeChoice] = useState<string>(INSTALL_SCOPE_SENTINEL);
  const [fieldErrors, setFieldErrors] = useState<KnownSourceFormErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  // Remove confirmation state
  const [removingSource, setRemovingSource] = useState<KnownSource | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const sourcesQuery = useQuery({
    queryKey: ["known-sources"],
    queryFn: () => api.v1.get("/admin/v1/known-sources", { query: {} }),
  });

  const keysQuery = useQuery({
    queryKey: ["keys", "known-sources-picker"],
    queryFn: () => api.v1.get("/admin/v1/keys", { query: {} }),
  });

  const eligibleKeys: Key[] = useMemo(
    () =>
      (keysQuery.data?.keys ?? []).filter(
        (k) => k.status !== "revoked" && k.kind !== "canary",
      ),
    [keysQuery.data],
  );

  const filterKeyOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const k of keysQuery.data?.keys ?? []) {
      if (k.kind === "canary") continue;
      byId.set(k.id, k.name ? `${k.name} (${k.id})` : k.id);
    }
    for (const s of sourcesQuery.data?.known_sources ?? []) {
      if (s.scope && !byId.has(s.scope)) {
        byId.set(s.scope, s.key_name ? `${s.key_name} (${s.scope})` : s.scope);
      }
    }
    return [...byId.entries()].map(([id, labelText]) => ({ id, label: labelText }));
  }, [keysQuery.data, sourcesQuery.data]);

  const sources = sourcesQuery.data?.known_sources ?? [];

  const counts = useMemo(() => {
    let install = 0;
    let keyScoped = 0;
    for (const s of sources) {
      if (!s.scope) install++;
      else keyScoped++;
    }
    return { total: sources.length, install, keyScoped };
  }, [sources]);

  const filteredSources = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sources.filter((s) => {
      if (scopeMode === "install" && s.scope) return false;
      if (scopeMode === "key") {
        if (!s.scope) return false;
        if (selectedKeyFilter !== ANY_KEY_SENTINEL && s.scope !== selectedKeyFilter) {
          return false;
        }
      }
      if (kindFilter !== "all" && s.kind !== kindFilter) return false;
      if (!q) return true;
      const hay = [
        s.label,
        s.kind,
        s.value,
        formatSourceValue(s),
        s.scope ?? "every key",
        s.key_name ?? "",
        s.created_by,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [sources, scopeMode, selectedKeyFilter, kindFilter, search]);

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    const nextErrors = validateKnownSourceInput({ kind, value, label });
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      return;
    }

    setAdding(true);
    try {
      await api.v1.post("/admin/v1/known-sources", {
        body: {
          kind,
          value: value.trim(),
          label: label.trim(),
          key: scopeChoice === INSTALL_SCOPE_SENTINEL ? undefined : scopeChoice,
        },
      });
      setValue("");
      setLabel("");
      setFieldErrors({});
      setFormSuccess("Known source added.");
      await queryClient.invalidateQueries({ queryKey: ["known-sources"] });
    } catch (err) {
      if (err instanceof ApiError) {
        setFormError(err.message);
      } else {
        setFormError("Could not add known source.");
      }
    } finally {
      setAdding(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!removingSource) return;
    setRemovingBusy(true);
    setRemoveError(null);
    try {
      await api.v1.del("/admin/v1/known-sources/{id}", {
        path: { id: removingSource.id },
      });
      setRemovingSource(null);
      await queryClient.invalidateQueries({ queryKey: ["known-sources"] });
    } catch (err) {
      if (err instanceof ApiError) {
        setRemoveError(err.message);
      } else {
        setRemoveError("Failed to remove known source.");
      }
    } finally {
      setRemovingBusy(false);
    }
  };

  const activeKindMeta = KIND_META[kind];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Known Sources</h1>
        <p className="text-sm text-[var(--muted-fg)]">
          Approved CIDRs, countries, ASNs, and clients that legitimate traffic uses so it stops
          raising new-location alerts.
        </p>
      </div>

      <Alert variant="info" data-testid="known-sources-canary-notice" className="flex items-start gap-2.5">
        <Info className="h-4 w-4 shrink-0 text-[var(--accent)] mt-0.5" aria-hidden="true" />
        <p className="text-xs leading-relaxed">
          <strong>Known sources never silence a canary.</strong> They only suppress location-anomaly
          detections for standard virtual keys. A canary&apos;s own ignore list is the only thing
          that suppresses canary alerts.
        </p>
      </Alert>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Plus className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <span>Add Known Source</span>
          </CardTitle>
          <CardDescription>
            Trust a network, country, AS number, or client for every key or a single virtual key.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            data-testid="add-known-source-form"
            onSubmit={(e) => void handleAdd(e)}
            noValidate
            className="space-y-4"
          >
            {formError && <Alert variant="danger">{formError}</Alert>}
            {formSuccess && <Alert variant="success">{formSuccess}</Alert>}

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label htmlFor="source-kind">Kind</Label>
                <Select
                  value={kind}
                  onValueChange={(next) => {
                    setKind(next as SourceKind);
                    setFieldErrors((prev) => ({ ...prev, kind: undefined, value: undefined }));
                  }}
                >
                  <SelectTrigger id="source-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cidr">CIDR / IP address</SelectItem>
                    <SelectItem value="country">Country code</SelectItem>
                    <SelectItem value="asn">ASN (network operator)</SelectItem>
                    <SelectItem value="client">Client (program)</SelectItem>
                  </SelectContent>
                </Select>
                {fieldErrors.kind && (
                  <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                    {fieldErrors.kind}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="source-value">Value</Label>
                <Input
                  id="source-value"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  placeholder={activeKindMeta.placeholder}
                  maxLength={128}
                  aria-invalid={fieldErrors.value ? "true" : undefined}
                />
                {fieldErrors.value && (
                  <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                    {fieldErrors.value}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="source-label">Label</Label>
                <Input
                  id="source-label"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="Berlin office"
                  maxLength={64}
                  aria-invalid={fieldErrors.label ? "true" : undefined}
                />
                {fieldErrors.label && (
                  <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                    {fieldErrors.label}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="source-scope">Applies to</Label>
                <Select value={scopeChoice} onValueChange={setScopeChoice}>
                  <SelectTrigger id="source-scope">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={INSTALL_SCOPE_SENTINEL}>
                      Install-wide (every key)
                    </SelectItem>
                    {eligibleKeys.map((k) => (
                      <SelectItem key={k.id} value={k.id}>
                        Only: {k.name ? `${k.name} (${k.id})` : k.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-[var(--muted-fg)]">{activeKindMeta.help}</p>
              <Button type="submit" disabled={adding}>
                {adding ? "Adding…" : "Add known source"}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {sourcesQuery.isError && (
        <Alert variant="danger">
          Could not load known sources. Please retry or check your session.
        </Alert>
      )}

      <Card>
        <CardHeader className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label="Filter by scope"
            >
              <Button
                type="button"
                size="sm"
                variant={scopeMode === "all" ? "primary" : "outline"}
                onClick={() => setScopeMode("all")}
              >
                All ({counts.total})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={scopeMode === "install" ? "primary" : "outline"}
                onClick={() => setScopeMode("install")}
              >
                Install-wide ({counts.install})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={scopeMode === "key" ? "primary" : "outline"}
                onClick={() => setScopeMode("key")}
              >
                Specific Virtual Key ({counts.keyScoped})
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
              {scopeMode === "key" && (
                <div className="w-full sm:w-56">
                  <Select value={selectedKeyFilter} onValueChange={setSelectedKeyFilter}>
                    <SelectTrigger aria-label="Filter by virtual key">
                      <SelectValue placeholder="Choose virtual key" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={ANY_KEY_SENTINEL}>All key-scoped rules</SelectItem>
                      {filterKeyOptions.map((opt) => (
                        <SelectItem key={opt.id} value={opt.id}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="w-36">
                <Select
                  value={kindFilter}
                  onValueChange={(v) => setKindFilter(v as "all" | SourceKind)}
                >
                  <SelectTrigger aria-label="Filter by kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All kinds</SelectItem>
                    <SelectItem value="cidr">CIDR</SelectItem>
                    <SelectItem value="country">Country</SelectItem>
                    <SelectItem value="asn">ASN</SelectItem>
                    <SelectItem value="client">Client</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="relative flex-1 sm:w-64">
                <Search
                  className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-[var(--muted-fg)]"
                  aria-hidden="true"
                />
                <Input
                  aria-label="Search known sources"
                  placeholder="Search label, value, key…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="pl-8"
                />
              </div>
            </div>
          </div>
        </CardHeader>

        <CardContent>
          {sourcesQuery.isLoading ? (
            <p className="py-6 text-sm text-[var(--muted-fg)]">Loading known sources…</p>
          ) : sources.length === 0 ? (
            <div className="rounded-lg border border-dashed border-[var(--border)] p-6 text-center space-y-2">
              <Globe className="mx-auto h-8 w-8 text-[var(--accent)]" aria-hidden="true" />
              <p className="text-sm font-semibold">No known sources configured yet</p>
              <p className="text-xs text-[var(--muted-fg)] max-w-md mx-auto">
                Add a CIDR, country, AS number, or client above, or use &ldquo;This was me&rdquo;
                while resolving an incident.
              </p>
            </div>
          ) : filteredSources.length === 0 ? (
            <p className="py-6 text-sm text-[var(--muted-fg)]">
              No known sources match the current filter.
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {filteredSources.map((s) => {
                const meta = KIND_META[s.kind as SourceKind];
                return (
                  <li
                    key={s.id}
                    data-testid={`known-source-row-${s.id}`}
                    className="py-3.5 first:pt-1 last:pb-1 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-sm">{s.label}</span>
                        <Badge variant="neutral">{meta?.badge ?? s.kind}</Badge>
                        <code className="rounded bg-[var(--muted)] px-1.5 py-0.5 text-xs font-mono">
                          {formatSourceValue(s)}
                        </code>
                        {s.scope ? (
                          <Badge variant="accent">
                            <Link to={`/keys/${s.scope}`} className="hover:underline">
                              Key: {s.key_name || s.scope}
                            </Link>
                          </Badge>
                        ) : (
                          <Badge variant="success">Every key</Badge>
                        )}
                      </div>
                      <p className="text-xs text-[var(--muted-fg)]">
                        Added by {s.created_by} · {formatDateTime(s.created_at)}
                      </p>
                    </div>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={`Remove ${s.label}`}
                      onClick={() => {
                        setRemoveError(null);
                        setRemovingSource(s);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Remove
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {removingSource && (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !removingBusy) setRemovingSource(null);
          }}
        >
          <DialogContent data-testid="remove-known-source-dialog">
            <DialogHeader>
              <DialogTitle>Remove known source &ldquo;{removingSource.label}&rdquo;?</DialogTitle>
              <DialogDescription>
                Use from{" "}
                <code className="font-mono text-xs">{formatSourceValue(removingSource)}</code> (
                {removingSource.kind}) will count as a new location again for{" "}
                {removingSource.scope
                  ? removingSource.key_name || removingSource.scope
                  : "every virtual key"}
                .
              </DialogDescription>
            </DialogHeader>

            <div className="mt-4 space-y-3 text-xs text-[var(--muted-fg)]">
              {removeError && <Alert variant="danger">{removeError}</Alert>}
              <ul className="list-disc pl-5 space-y-1">
                <li>No virtual key is blocked or unblocked, and existing incidents stay unchanged.</li>
                <li>Places a key already called from remain in its learned baseline.</li>
              </ul>
              <div className="flex justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setRemovingSource(null)}
                  disabled={removingBusy}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  disabled={removingBusy}
                  onClick={() => void handleConfirmRemove()}
                >
                  {removingBusy ? "Removing…" : "Remove known source"}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
