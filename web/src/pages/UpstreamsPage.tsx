import { useQuery } from "@tanstack/react-query";
import {
  CheckCircle2,
  KeyRound,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider.tsx";
import {
  ShowOnceSecretModal,
  type ShowOnceSecretEntry,
} from "../components/ShowOnceSecretModal.tsx";
import { sanitizeUntrustedText } from "../components/overview/overviewLogic.ts";
import { useShowOnceSecret } from "../hooks/useShowOnceSecret.ts";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card.tsx";
import {
  AddCredentialDialog,
  CompromiseCredentialDialog,
  EditCredentialDialog,
  RemoveCredentialDialog,
  type CompromisedCredential,
  type CredentialTarget,
} from "./CredentialDialogs.tsx";
import {
  CreateUpstreamDialog,
  EditUpstreamDialog,
  PresetSyncDialog,
  RemoveUpstreamDialog,
} from "./UpstreamsDialogs.tsx";
import {
  dependentKeysForCredential,
  describeAuth,
  formatMultiplierPPM,
  formatProviderURL,
  formatTimestamp,
  type KeyItem,
  type Upstream,
} from "./upstreamsHelpers.ts";

export function UpstreamsPage() {
  const { api } = useAuth();
  const [createOpen, setCreateOpen] = useState(false);
  const [editingUpstream, setEditingUpstream] = useState<Upstream | null>(null);
  const [syncingUpstream, setSyncingUpstream] = useState<Upstream | null>(null);
  const [removingUpstream, setRemovingUpstream] = useState<Upstream | null>(null);
  const [addingCredFor, setAddingCredFor] = useState<Upstream | null>(null);
  const [editingCred, setEditingCred] = useState<CredentialTarget | null>(null);
  const [removingCred, setRemovingCred] = useState<CredentialTarget | null>(null);
  const [compromisingCred, setCompromisingCred] = useState<CredentialTarget | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const rotatedKeysModal = useShowOnceSecret<{
    title: string;
    description: string;
    secrets: ShowOnceSecretEntry[];
  }>(null);

  const upstreamsQuery = useQuery({
    queryKey: ["upstreams"],
    queryFn: () => api.v1.get("/admin/v1/upstreams"),
  });

  const presetsQuery = useQuery({
    queryKey: ["presets"],
    queryFn: () => api.v1.get("/admin/v1/presets"),
  });

  const keysQuery = useQuery({
    queryKey: ["keys"],
    queryFn: () => api.v1.get("/admin/v1/keys", { query: {} }),
  });

  const upstreams: Upstream[] = upstreamsQuery.data?.upstreams ?? [];
  const keys: KeyItem[] = keysQuery.data?.keys ?? [];
  const presets = presetsQuery.data?.presets ?? [];

  const dependentByCredentialId = useMemo(() => {
    const map = new Map<string, KeyItem[]>();
    for (const u of upstreams) {
      for (const cred of u.credentials ?? []) {
        map.set(cred.id, dependentKeysForCredential(keys, cred.id));
      }
    }
    return map;
  }, [upstreams, keys]);

  const removingUpstreamDependentCount = useMemo(() => {
    if (!removingUpstream) return 0;
    let total = 0;
    for (const c of removingUpstream.credentials ?? []) {
      total += (dependentByCredentialId.get(c.id) ?? []).length;
    }
    return total;
  }, [removingUpstream, dependentByCredentialId]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">Upstreams &amp; Credentials</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Configure provider upstreams, review preset sync updates, and manage sealed provider
            credentials and leak compromises. Credentials are sealed at rest and never shown again.
          </p>
        </div>
        <Button
          type="button"
          onClick={() => setCreateOpen(true)}
          disabled={presetsQuery.isLoading && presets.length === 0}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>Add upstream</span>
        </Button>
      </div>

      {statusMessage && (
        <Alert variant="success" className="flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{statusMessage}</span>
        </Alert>
      )}

      {upstreamsQuery.isLoading ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-[var(--muted-fg)]">
            Loading upstreams and credentials…
          </CardContent>
        </Card>
      ) : upstreamsQuery.isError ? (
        <Alert variant="danger">
          {upstreamsQuery.error instanceof Error
            ? upstreamsQuery.error.message
            : "Could not load upstreams."}
        </Alert>
      ) : upstreams.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Server className="h-5 w-5 text-[var(--muted-fg)]" aria-hidden="true" />
              <span>No upstreams configured yet</span>
            </CardTitle>
            <CardDescription>
              Connect a provider from the built-in presets or define a custom upstream endpoint
              before minting virtual keys.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <ul className="space-y-5">
          {upstreams.map((upstream) => {
            const providerURL = formatProviderURL(
              upstream.tls,
              upstream.host,
              upstream.port,
              upstream.sdk_base_path ?? "",
            );
            const creds = upstream.credentials ?? [];
            return (
              <li key={upstream.id}>
                <Card data-testid={`upstream-card-${upstream.name}`}>
                  <CardHeader className="pb-3 border-b border-[var(--border)]">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-lg">
                            <bdi>{sanitizeUntrustedText(upstream.name)}</bdi>
                          </CardTitle>
                          {upstream.preset ? (
                            <Badge variant="accent">
                              Preset: {sanitizeUntrustedText(upstream.preset)} v
                              {upstream.preset_version ?? 0}
                            </Badge>
                          ) : (
                            <Badge variant="neutral">Custom upstream</Badge>
                          )}
                          <Badge variant="neutral">Profile: {upstream.profile}</Badge>
                          {upstream.tls ? (
                            <Badge variant="success">TLS</Badge>
                          ) : (
                            <Badge variant="warn">Plain HTTP</Badge>
                          )}
                          {upstream.update_available && (
                            <Badge variant="warn">Update available</Badge>
                          )}
                        </div>
                        <CardDescription className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                          <span>
                            Provider URL:{" "}
                            <code className="text-[var(--fg)] font-mono">
                              {sanitizeUntrustedText(providerURL)}
                            </code>
                          </span>
                          {upstream.base_url && (
                            <span>
                              Proxy URL:{" "}
                              <code className="text-[var(--fg)] font-mono">
                                {sanitizeUntrustedText(upstream.base_url)}
                              </code>
                            </span>
                          )}
                        </CardDescription>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {upstream.preset && (
                          <Button
                            type="button"
                            variant={upstream.update_available ? "primary" : "outline"}
                            size="sm"
                            onClick={() => setSyncingUpstream(upstream)}
                          >
                            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {upstream.update_available ? "Review & sync preset" : "Preset sync"}
                            </span>
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setEditingUpstream(upstream)}
                        >
                          <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Edit</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setAddingCredFor(upstream)}
                        >
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Add credential</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setRemovingUpstream(upstream)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" aria-hidden="true" />
                          <span>Remove</span>
                        </Button>
                      </div>
                    </div>
                  </CardHeader>

                  <CardContent className="pt-4 space-y-4">
                    <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
                      <div className="space-y-0.5">
                        <dt className="text-[var(--muted-fg)]">Endpoint</dt>
                        <dd className="font-mono text-[var(--fg)] break-all">
                          {sanitizeUntrustedText(upstream.host)}:{upstream.port} (
                          {upstream.tls ? "TLS" : "no TLS"})
                          {upstream.server_name
                            ? ` · SNI ${sanitizeUntrustedText(upstream.server_name)}`
                            : ""}
                        </dd>
                      </div>
                      <div className="space-y-0.5">
                        <dt className="text-[var(--muted-fg)]">Authentication</dt>
                        <dd className="font-mono text-[var(--fg)] break-all">
                          {sanitizeUntrustedText(describeAuth(upstream.auth))}
                        </dd>
                      </div>
                      <div className="space-y-0.5">
                        <dt className="text-[var(--muted-fg)]">Price multiplier</dt>
                        <dd className="text-[var(--fg)]">
                          {formatMultiplierPPM(upstream.price_multiplier_ppm)}
                        </dd>
                      </div>
                      <div className="space-y-0.5">
                        <dt className="text-[var(--muted-fg)]">SDK &amp; Metering</dt>
                        <dd className="text-[var(--fg)]">
                          {upstream.sdk_env ? (
                            <code className="font-mono">
                              {sanitizeUntrustedText(upstream.sdk_env)}
                            </code>
                          ) : (
                            "No SDK env"
                          )}
                          {upstream.sdk_base_path ? (
                            <>
                              {" "}
                              ·{" "}
                              <code className="font-mono">
                                {sanitizeUntrustedText(upstream.sdk_base_path)}
                              </code>
                            </>
                          ) : null}
                          {upstream.profile === "openai"
                            ? ` · stream usage ${upstream.inject_usage ? "injected" : "off"}`
                            : ""}
                        </dd>
                      </div>
                    </dl>

                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-[var(--muted-fg)]">
                        Path allowlist ({upstream.path_allowlist.length})
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {upstream.path_allowlist.map((rule) => (
                          <code
                            key={rule}
                            className="rounded border border-[var(--border)] bg-[var(--muted)] px-2 py-0.5 text-xs font-mono"
                          >
                            {sanitizeUntrustedText(rule)}
                          </code>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-2 border-t border-[var(--border)] pt-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold flex items-center gap-1.5">
                          <KeyRound className="h-4 w-4 text-[var(--muted-fg)]" aria-hidden="true" />
                          <span>Credentials ({creds.length})</span>
                        </h3>
                      </div>

                      {creds.length === 0 ? (
                        <p className="text-xs text-[var(--muted-fg)]">
                          No credentials stored yet. Add a provider credential before creating
                          virtual keys on this upstream.
                        </p>
                      ) : (
                        <ul className="space-y-2">
                          {creds.map((cred) => {
                            const depKeys = dependentByCredentialId.get(cred.id) ?? [];
                            return (
                              <li
                                key={cred.id}
                                data-testid={`credential-row-${cred.name}`}
                                className="rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3 flex flex-wrap items-center justify-between gap-3"
                              >
                                <div className="space-y-1 min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-medium text-sm">
                                      <bdi>{sanitizeUntrustedText(cred.name)}</bdi>
                                    </span>
                                    <Badge variant="neutral">
                                      {cred.last4
                                        ? `Ends in ••••${sanitizeUntrustedText(cred.last4)}`
                                        : "Short secret (last 4 hidden)"}
                                    </Badge>
                                    <Badge variant={depKeys.length > 0 ? "accent" : "neutral"}>
                                      {depKeys.length === 1
                                        ? "1 dependent key"
                                        : `${depKeys.length} dependent keys`}
                                    </Badge>
                                    {depKeys.length > 0 && (
                                      <Link
                                        to="/keys"
                                        className="text-xs text-[var(--accent)] hover:underline"
                                      >
                                        View keys
                                      </Link>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-[var(--muted-fg)]">
                                    <span>Created {formatTimestamp(cred.created_at)}</span>
                                    <span>
                                      {cred.rotated_at
                                        ? `Rotated ${formatTimestamp(cred.rotated_at)}`
                                        : "Never rotated"}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setEditingCred({ upstream, credential: cred })}
                                  >
                                    Rename / replace secret
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setCompromisingCred({ upstream, credential: cred })}
                                  >
                                    <ShieldAlert
                                      className="h-3.5 w-3.5 text-[var(--warn)]"
                                      aria-hidden="true"
                                    />
                                    <span>Compromise</span>
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => setRemovingCred({ upstream, credential: cred })}
                                  >
                                    <Trash2
                                      className="h-3.5 w-3.5 text-[var(--danger)]"
                                      aria-hidden="true"
                                    />
                                    <span>Remove</span>
                                  </Button>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <CreateUpstreamDialog
        open={createOpen}
        presets={presets}
        onClose={() => setCreateOpen(false)}
        onSuccess={(created) => {
          setCreateOpen(false);
          setStatusMessage(`Upstream "${sanitizeUntrustedText(created.name)}" created.`);
        }}
      />

      <EditUpstreamDialog
        upstream={editingUpstream}
        onClose={() => setEditingUpstream(null)}
        onSuccess={(updated) => {
          setEditingUpstream(null);
          setStatusMessage(`Upstream "${sanitizeUntrustedText(updated.name)}" updated.`);
        }}
      />

      <PresetSyncDialog
        upstream={syncingUpstream}
        onClose={() => setSyncingUpstream(null)}
        onSuccess={(synced) => {
          setSyncingUpstream(null);
          setStatusMessage(
            `Upstream "${sanitizeUntrustedText(synced.name)}" synced to preset v${synced.preset_version ?? 0}.`,
          );
        }}
      />

      <RemoveUpstreamDialog
        upstream={removingUpstream}
        dependentCount={removingUpstreamDependentCount}
        onClose={() => setRemovingUpstream(null)}
        onSuccess={(removed) => {
          setRemovingUpstream(null);
          setStatusMessage(`Upstream "${sanitizeUntrustedText(removed.name)}" removed.`);
        }}
      />

      <AddCredentialDialog
        upstream={addingCredFor}
        onClose={() => setAddingCredFor(null)}
        onSuccess={(created) => {
          setAddingCredFor(null);
          setStatusMessage(
            `Credential "${sanitizeUntrustedText(created.name)}" added to "${sanitizeUntrustedText(created.upstream)}".`,
          );
        }}
      />

      <EditCredentialDialog
        target={editingCred}
        onClose={() => setEditingCred(null)}
        onSuccess={(updated) => {
          setEditingCred(null);
          setStatusMessage(`Credential "${sanitizeUntrustedText(updated.name)}" updated.`);
        }}
      />

      <RemoveCredentialDialog
        target={removingCred}
        dependentKeys={
          removingCred ? (dependentByCredentialId.get(removingCred.credential.id) ?? []) : []
        }
        onClose={() => setRemovingCred(null)}
        onSuccess={(removed) => {
          setRemovingCred(null);
          setStatusMessage(
            `Credential "${sanitizeUntrustedText(removed.name)}" removed and its secret wiped.`,
          );
        }}
      />

      <CompromiseCredentialDialog
        target={compromisingCred}
        dependentKeys={
          compromisingCred
            ? (dependentByCredentialId.get(compromisingCred.credential.id) ?? [])
            : []
        }
        onClose={() => setCompromisingCred(null)}
        onSuccess={(res: CompromisedCredential) => {
          setCompromisingCred(null);
          const count = res.rotated_keys.length;
          if (count === 0) {
            setStatusMessage(
              `Credential "${sanitizeUntrustedText(res.credential.name)}" replaced. No non-revoked virtual keys used it.`,
            );
            return;
          }
          rotatedKeysModal.present({
            title: `New secrets for ${count} ${count === 1 ? "key" : "keys"} on ${sanitizeUntrustedText(res.credential.name)}`,
            description: `The old virtual key secrets stopped working immediately. Copy ${count === 1 ? "this secret" : `all ${count} secrets`} before closing.`,
            secrets: res.rotated_keys.map((item) => {
              const meta: Array<{ label: string; value: string }> = [];
              if (item.sdk_env) meta.push({ label: "SDK env", value: item.sdk_env });
              if (item.key.note) {
                meta.push({ label: "Note", value: sanitizeUntrustedText(item.key.note) });
              }
              return {
                id: item.key.id,
                label: sanitizeUntrustedText(item.key.name || item.key.id),
                badge: item.key.status === "disabled" ? "disabled" : undefined,
                secret: item.secret,
                meta,
              };
            }),
          });
          setStatusMessage(
            `Credential "${sanitizeUntrustedText(res.credential.name)}" replaced and ${count} virtual ${count === 1 ? "key" : "keys"} rotated.`,
          );
        }}
      />

      <ShowOnceSecretModal
        secrets={rotatedKeysModal.value?.secrets ?? null}
        onClear={rotatedKeysModal.clear}
        title={rotatedKeysModal.value?.title ?? ""}
        description={rotatedKeysModal.value?.description}
      />
    </div>
  );
}
