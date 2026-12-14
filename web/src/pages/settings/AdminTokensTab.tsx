import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { ApiError } from "../../api/client.ts";
import type { components } from "../../api/types.ts";
import { useAuth } from "../../auth/AuthProvider.tsx";
import { ShowOnceSecretModal } from "../../components/ShowOnceSecretModal.tsx";
import { Alert, Badge } from "../../components/ui/alert.tsx";
import { Button } from "../../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../../components/ui/card.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { formatTimestamp, validateAdminTokenName } from "./settingsHelpers.ts";

type AdminToken = components["schemas"]["AdminToken"];

interface RevealedTokenSecret {
  name: string;
  secret: string;
  action: "created" | "rotated";
}

type PendingTokenAction =
  | { kind: "rotate"; name: string }
  | { kind: "revoke"; name: string }
  | null;

export function AdminTokensTab() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const tokensQuery = useQuery({
    queryKey: ["admin-tokens"],
    queryFn: () => api.v1.get("/admin/v1/admin-tokens"),
  });

  const [newName, setNewName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [createBusy, setCreateBusy] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingTokenAction>(null);
  const [mutatingName, setMutatingName] = useState<string | null>(null);

  const [revealed, setRevealed] = useState<RevealedTokenSecret | null>(null);

  const tokens = useMemo<AdminToken[]>(() => {
    const list = tokensQuery.data?.tokens ?? [];
    return [...list].sort((a, b) => {
      const aRevoked = Boolean(a.revoked_at);
      const bRevoked = Boolean(b.revoked_at);
      if (aRevoked !== bRevoked) return aRevoked ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  }, [tokensQuery.data]);

  const liveCount = useMemo(
    () => tokens.filter((t) => !t.revoked_at).length,
    [tokens],
  );

  const refreshTokens = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["admin-tokens"] }),
      queryClient.invalidateQueries({ queryKey: ["audit"] }),
    ]);
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setActionError(null);
    setActionNotice(null);

    const trimmed = newName.trim();
    const err = validateAdminTokenName(trimmed);
    if (err) {
      setNameError(err);
      return;
    }
    setNameError(null);
    setCreateBusy(true);
    try {
      const created = await api.v1.post("/admin/v1/admin-tokens", {
        body: { name: trimmed },
      });
      setNewName("");
      setRevealed({
        name: created.token.name,
        secret: created.secret,
        action: "created",
      });
      await refreshTokens();
    } catch (errVal) {
      if (errVal instanceof ApiError) {
        setActionError(
          errVal.isStepUpRequired
            ? "Step-up confirmation was cancelled. Token was not created."
            : errVal.message,
        );
      } else {
        setActionError("Could not create admin token.");
      }
    } finally {
      setCreateBusy(false);
    }
  };

  const handleConfirmPendingAction = async () => {
    if (!pendingAction) return;
    const { kind, name } = pendingAction;
    setPendingAction(null);
    setActionError(null);
    setActionNotice(null);
    setMutatingName(name);
    try {
      if (kind === "rotate") {
        const rotated = await api.v1.post("/admin/v1/admin-tokens/{name}/rotate", {
          path: { name },
        });
        setRevealed({
          name: rotated.token.name,
          secret: rotated.secret,
          action: "rotated",
        });
        setActionNotice(`Admin token "${name}" rotated. The previous secret no longer works.`);
      } else {
        await api.v1.post("/admin/v1/admin-tokens/{name}/revoke", {
          path: { name },
        });
        setActionNotice(`Admin token "${name}" revoked.`);
      }
      await refreshTokens();
    } catch (errVal) {
      if (errVal instanceof ApiError) {
        setActionError(
          errVal.isStepUpRequired
            ? `Step-up confirmation was cancelled. Admin token "${name}" was not modified.`
            : errVal.message,
        );
      } else {
        setActionError(`Could not ${kind} admin token "${name}".`);
      }
    } finally {
      setMutatingName(null);
    }
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <span>Create Admin Token</span>
          </CardTitle>
          <CardDescription>
            Mint bearer tokens (<code>kma_…</code>) for automated scripts or CI calling{" "}
            <code>/admin/v1/*</code>. Creating, rotating, and revoking tokens requires step-up
            password confirmation.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handleCreate(e)} noValidate className="space-y-4 max-w-lg">
            {actionError && <Alert variant="danger">{actionError}</Alert>}
            {actionNotice && <Alert variant="success">{actionNotice}</Alert>}

            <div className="flex flex-wrap items-end gap-2">
              <div className="flex-1 min-w-[220px] space-y-1.5">
                <Label htmlFor="admin-token-name">Token name</Label>
                <Input
                  id="admin-token-name"
                  value={newName}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    if (nameError) setNameError(null);
                  }}
                  placeholder="ci-deploy"
                  autoComplete="off"
                  aria-invalid={nameError ? "true" : undefined}
                />
              </div>
              <Button type="submit" disabled={createBusy}>
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{createBusy ? "Creating…" : "Create admin token"}</span>
              </Button>
            </div>
            <p className="text-xs text-[var(--muted-fg)]">
              1 to 63 of <code>a-z</code>, <code>0-9</code>, <code>.</code>, <code>_</code>, and{" "}
              <code>-</code>, starting with a letter or digit. A revoked token&apos;s name stays
              taken.
            </p>
            {nameError && (
              <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                {nameError}
              </p>
            )}
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle>Programmatic Admin Tokens</CardTitle>
              <CardDescription>
                Each token&apos;s name is recorded as the actor on audit entries created with it.
              </CardDescription>
            </div>
            <Badge variant="neutral">{liveCount} live</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {liveCount <= 1 && tokens.length > 0 && (
            <Alert variant="info" className="flex items-start gap-2 text-xs">
              <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-[var(--accent)]" aria-hidden="true" />
              <span>
                At least one live admin token must remain active so you are never locked out of
                programmatic recovery. Create another live token before revoking the last one.
              </span>
            </Alert>
          )}

          {tokensQuery.isLoading ? (
            <p className="text-sm text-[var(--muted-fg)]">Loading admin tokens…</p>
          ) : tokensQuery.isError ? (
            <Alert variant="danger">
              {tokensQuery.error instanceof ApiError
                ? tokensQuery.error.message
                : "Could not load admin tokens."}
            </Alert>
          ) : tokens.length === 0 ? (
            <p className="text-sm text-[var(--muted-fg)]">No admin tokens configured yet.</p>
          ) : (
            <div className="space-y-2">
              {tokens.map((token) => {
                const revoked = Boolean(token.revoked_at);
                const isLastLive = !revoked && liveCount <= 1;
                const isMutating = mutatingName === token.name;
                const isPendingThis = pendingAction?.name === token.name;

                return (
                  <div
                    key={token.name}
                    data-testid={`admin-token-row-${token.name}`}
                    className="rounded-lg border border-[var(--border)] p-3.5 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm font-semibold">{token.name}</span>
                          {revoked ? (
                            <Badge variant="neutral">Revoked</Badge>
                          ) : (
                            <Badge variant="success">Live</Badge>
                          )}
                        </div>
                        <p className="text-xs text-[var(--muted-fg)]">
                          Created {formatTimestamp(token.created_at)}
                          {" · "}
                          {token.last_used_at
                            ? `Last used ${formatTimestamp(token.last_used_at)}`
                            : "Never used"}
                          {token.revoked_at
                            ? ` · Revoked ${formatTimestamp(token.revoked_at)}`
                            : ""}
                        </p>
                      </div>

                      {!revoked && (
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isMutating}
                            onClick={() =>
                              setPendingAction({ kind: "rotate", name: token.name })
                            }
                          >
                            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Rotate</span>
                          </Button>
                          <Button
                            type="button"
                            variant="danger"
                            size="sm"
                            disabled={isMutating || isLastLive}
                            title={
                              isLastLive
                                ? "Create another live admin token before revoking the last one"
                                : undefined
                            }
                            onClick={() =>
                              setPendingAction({ kind: "revoke", name: token.name })
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Revoke</span>
                          </Button>
                        </div>
                      )}
                    </div>

                    {isPendingThis && (
                      <div
                        data-testid={`confirm-${pendingAction.kind}-${token.name}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--warn)]/40 bg-[var(--warn-bg)] px-3 py-2 text-xs"
                      >
                        <span>
                          {pendingAction.kind === "rotate"
                            ? `Rotate "${token.name}"? Its previous secret will stop working immediately.`
                            : `Revoke "${token.name}" permanently? This cannot be undone and its name stays taken.`}
                        </span>
                        <div className="flex items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setPendingAction(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            variant={pendingAction.kind === "revoke" ? "danger" : "primary"}
                            size="sm"
                            onClick={() => void handleConfirmPendingAction()}
                          >
                            {pendingAction.kind === "rotate" ? "Confirm rotate" : "Confirm revoke"}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <ShowOnceSecretModal
        secret={revealed?.secret ?? null}
        onClear={() => setRevealed(null)}
        title={
          revealed?.action === "rotated"
            ? `Rotated admin token "${revealed.name}"`
            : `Created admin token "${revealed?.name ?? ""}"`
        }
        description="Copy this bearer admin token now. kman stores only its hash and will never display it again."
        secretLabel="Admin token"
        extraNotes={
          revealed
            ? [
                { label: "Token name", value: revealed.name },
                { label: "Header", value: "Authorization: Bearer <token>" },
                { label: "Scope", value: "/admin/v1/* Admin API" },
              ]
            : undefined
        }
      />
    </div>
  );
}
