import { AlertTriangle, RotateCcw, ShieldAlert, ShieldOff } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import type { components } from "../api/types.ts";
import {
  parseTokenList,
  reachesOnlyOwnMachine,
  validateCanaryCreate,
  validateCanaryUpdate,
  type CanaryCreateFormErrors,
  type CanaryUpdateFormErrors,
} from "./canarySourceValidation.ts";
import { Alert, Badge } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select.tsx";

export type Canary = components["schemas"]["Canary"];
export type CreatedCanary = components["schemas"]["CreatedCanary"];
export type Incident = components["schemas"]["Incident"];

export function canaryStateBadgeVariant(
  state: string,
): "danger" | "success" | "neutral" {
  if (state === "fired") return "danger";
  if (state === "armed") return "success";
  return "neutral";
}

export function formatOriginParts(origin?: Canary["last_use"]): string[] {
  if (!origin) return [];
  const parts: string[] = [];
  if (origin.country) parts.push(origin.country);
  if (origin.asn) {
    parts.push(origin.as_org ? `AS${origin.asn} (${origin.as_org})` : `AS${origin.asn}`);
  }
  if (origin.client) parts.push(origin.client);
  if (origin.address) parts.push(origin.address);
  return parts;
}

export function formatDateTime(raw?: string): string {
  if (!raw) return "Never";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toLocaleString();
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

export interface CreateCanaryDialogProps {
  open: boolean;
  defaultProxyURL?: string;
  onClose: () => void;
  onSubmit: (req: components["schemas"]["CreateCanaryRequest"]) => Promise<void>;
}

export function CreateCanaryDialog({
  open,
  defaultProxyURL,
  onClose,
  onSubmit,
}: CreateCanaryDialogProps) {
  const [planted, setPlanted] = useState("");
  const [name, setName] = useState("");
  const [format, setFormat] = useState<"env" | "shell" | "mcp" | "ci">("env");
  const [varName, setVarName] = useState("OPENAI_API_KEY");
  const [baseURL, setBaseURL] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [ignoreRaw, setIgnoreRaw] = useState("");
  const [errors, setErrors] = useState<CanaryCreateFormErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPlanted("");
    setName("");
    setFormat("env");
    setVarName("OPENAI_API_KEY");
    setBaseURL(defaultProxyURL ? `${defaultProxyURL.replace(/\/+$/, "")}/v1` : "");
    setTagsRaw("");
    setIgnoreRaw("");
    setErrors({});
    setServerError(null);
  }, [open, defaultProxyURL]);

  if (!open) return null;

  const loopbackWarning = baseURL.trim() !== "" && reachesOnlyOwnMachine(baseURL.trim());

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setServerError(null);
    const nextErrors = validateCanaryCreate({
      name,
      planted,
      format,
      varName,
      baseURL,
      tagsRaw,
      ignoreRaw,
    });
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      return;
    }

    const tags = parseTokenList(tagsRaw);
    const ignore = parseTokenList(ignoreRaw);
    setBusy(true);
    try {
      await onSubmit({
        planted: planted.trim(),
        name: name.trim() || undefined,
        format,
        var: varName.trim() || undefined,
        base_url: baseURL.trim() || undefined,
        tags: tags.length > 0 ? tags : undefined,
        ignore: ignore.length > 0 ? ignore : undefined,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setServerError(err.message);
      } else {
        setServerError("Could not create canary key.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
    >
      <DialogContent data-testid="create-canary-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>New Canary Key</span>
          </DialogTitle>
          <DialogDescription>
            Create a decoy key that forwards nothing and raises a critical alert when used.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} noValidate className="mt-4 space-y-4">
          {serverError && <Alert variant="danger">{serverError}</Alert>}

          <div className="space-y-1.5">
            <Label htmlFor="create-canary-planted">Where will you plant it?</Label>
            <Input
              id="create-canary-planted"
              value={planted}
              onChange={(e) => setPlanted(e.target.value)}
              placeholder="the deploy repository's .env file"
              maxLength={200}
              aria-invalid={errors.planted ? "true" : undefined}
            />
            <p className="text-xs text-[var(--muted-fg)]">
              Critical alerts name this exact place so you know where the leak happened.
            </p>
            {errors.planted && (
              <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                {errors.planted}
              </p>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="create-canary-name">Name (optional)</Label>
              <Input
                id="create-canary-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="deploy-decoy"
                maxLength={63}
                aria-invalid={errors.name ? "true" : undefined}
              />
              <p className="text-xs text-[var(--muted-fg)]">
                Never included in the planting snippet.
              </p>
              {errors.name && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {errors.name}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="create-canary-format">Planting format</Label>
              <Select
                value={format}
                onValueChange={(v) => setFormat(v as "env" | "shell" | "mcp" | "ci")}
              >
                <SelectTrigger id="create-canary-format">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="env">.env lines</SelectItem>
                  <SelectItem value="shell">Shell export</SelectItem>
                  <SelectItem value="mcp">MCP server config</SelectItem>
                  <SelectItem value="ci">GitHub Actions CI</SelectItem>
                </SelectContent>
              </Select>
              {errors.format && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {errors.format}
                </p>
              )}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="create-canary-var">Variable name (optional)</Label>
              <Input
                id="create-canary-var"
                value={varName}
                onChange={(e) => setVarName(e.target.value)}
                placeholder="OPENAI_API_KEY"
                maxLength={64}
                aria-invalid={errors.var ? "true" : undefined}
              />
              {errors.var && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {errors.var}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="create-canary-base-url">Proxy base URL (optional)</Label>
              <Input
                id="create-canary-base-url"
                value={baseURL}
                onChange={(e) => setBaseURL(e.target.value)}
                placeholder="https://kman.example.com/v1"
                maxLength={256}
                aria-invalid={errors.base_url ? "true" : undefined}
              />
              {errors.base_url && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {errors.base_url}
                </p>
              )}
            </div>
          </div>

          {loopbackWarning && (
            <Alert variant="warn" className="flex items-start gap-2 text-xs">
              <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5" aria-hidden="true" />
              <span>
                This loopback URL only reaches kman from this machine. Replace it with a reachable
                proxy URL so an external leak can still fire the canary.
              </span>
            </Alert>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="create-canary-tags">Tags (optional)</Label>
              <Input
                id="create-canary-tags"
                value={tagsRaw}
                onChange={(e) => setTagsRaw(e.target.value)}
                placeholder="team:sec, prod"
                aria-invalid={errors.tags ? "true" : undefined}
              />
              <p className="text-xs text-[var(--muted-fg)]">Comma or space separated.</p>
              {errors.tags && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {errors.tags}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="create-canary-ignore">Ignore list (optional)</Label>
              <Input
                id="create-canary-ignore"
                value={ignoreRaw}
                onChange={(e) => setIgnoreRaw(e.target.value)}
                placeholder="198.51.100.0/24"
                aria-invalid={errors.ignore ? "true" : undefined}
              />
              <p className="text-xs text-[var(--muted-fg)]">
                Scanner IPs or CIDRs (no wider than IPv4 /16 or IPv6 /32).
              </p>
              {errors.ignore && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {errors.ignore}
                </p>
              )}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Creating…" : "Create canary"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface InspectCanaryDialogProps {
  canary: Canary | null;
  incident?: Incident;
  onClose: () => void;
  onUpdate: (id: string, body: components["schemas"]["CanaryUpdate"]) => Promise<Canary>;
  onRequestReset: (canary: Canary) => void;
  onRevoke: (id: string) => Promise<void>;
}

export function InspectCanaryDialog({
  canary,
  incident,
  onClose,
  onUpdate,
  onRequestReset,
  onRevoke,
}: InspectCanaryDialogProps) {
  const [planted, setPlanted] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [ignoreRaw, setIgnoreRaw] = useState("");
  const [errors, setErrors] = useState<CanaryUpdateFormErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [revokeConfirmOpen, setRevokeConfirmOpen] = useState(false);
  const [revokeTyped, setRevokeTyped] = useState("");
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const loadedCanaryIDRef = useRef<string | null>(null);

  useEffect(() => {
    if (!canary) {
      loadedCanaryIDRef.current = null;
      return;
    }
    if (loadedCanaryIDRef.current === canary.id) {
      return;
    }
    loadedCanaryIDRef.current = canary.id;
    setPlanted(canary.planted);
    setTagsRaw(canary.tags.join(", "));
    setIgnoreRaw(canary.ignore.join(", "));
    setErrors({});
    setServerError(null);
    setSaveNotice(null);
    setRevokeConfirmOpen(false);
    setRevokeTyped("");
    setRevokeError(null);
  }, [canary]);

  if (!canary) return null;

  const isRevoked = canary.state === "revoked";
  const isFired = canary.state === "fired";
  const originParts = formatOriginParts(canary.last_use);
  const expectedRevokeLabel = canary.name || canary.id;

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setServerError(null);
    setSaveNotice(null);

    const nextErrors = validateCanaryUpdate({ planted, tagsRaw, ignoreRaw });
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    const nextPlanted = planted.trim();
    const nextTags = parseTokenList(tagsRaw);
    const nextIgnore = parseTokenList(ignoreRaw);

    const body: components["schemas"]["CanaryUpdate"] = {};
    if (nextPlanted !== canary.planted) body.planted = nextPlanted;
    if (!sameStringArray(nextTags, canary.tags)) body.tags = nextTags;
    if (!sameStringArray(nextIgnore, canary.ignore)) body.ignore = nextIgnore;

    if (
      body.planted === undefined &&
      body.tags === undefined &&
      body.ignore === undefined
    ) {
      setSaveNotice("No changes to save.");
      return;
    }

    setBusy(true);
    try {
      const updated = await onUpdate(canary.id, body);
      setPlanted(updated.planted);
      setTagsRaw(updated.tags.join(", "));
      setIgnoreRaw(updated.ignore.join(", "));
      setSaveNotice("Canary updated.");
    } catch (err) {
      if (err instanceof ApiError) {
        setServerError(err.message);
      } else {
        setServerError("Failed to update canary.");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async () => {
    if (revokeTyped.trim() !== expectedRevokeLabel) {
      setRevokeError(`Type "${expectedRevokeLabel}" to permanently revoke this canary.`);
      return;
    }
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      await onRevoke(canary.id);
      onClose();
    } catch (err) {
      if (err instanceof ApiError) {
        setRevokeError(err.message);
      } else {
        setRevokeError("Failed to revoke canary.");
      }
    } finally {
      setRevokeBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy && !revokeBusy) onClose();
      }}
    >
      <DialogContent data-testid="inspect-canary-dialog">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{canary.name || canary.planted}</DialogTitle>
            <Badge variant={canaryStateBadgeVariant(canary.state)}>{canary.state}</Badge>
          </div>
          <DialogDescription>
            Canary ID <code className="font-mono text-xs">{canary.id}</code>
            {!canary.name && " · Unnamed canary (identified by planted location)"}
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 space-y-5">
          {isFired && (
            <Alert variant="warn" className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium">
                  This canary fired. Someone read the planted location and used it.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {incident && (
                    <Button asChild variant="outline" size="sm">
                      <Link to={`/incidents/${incident.id}`}>
                        View Incident #{incident.id}
                      </Link>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => onRequestReset(canary)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Reset to armed
                  </Button>
                </div>
              </div>
              <p className="text-xs text-[var(--muted-fg)]">
                Arming the canary again does not resolve open incidents; resolve the incident on its
                page once remediated.
              </p>
            </Alert>
          )}

          {!isFired && incident && (
            <Alert variant="info" className="flex items-center justify-between gap-2">
              <span className="text-xs">
                Latest incident: #{incident.id} ({incident.state})
              </span>
              <Button asChild variant="outline" size="sm">
                <Link to={`/incidents/${incident.id}`}>View Incident #{incident.id}</Link>
              </Button>
            </Alert>
          )}

          <dl className="grid gap-3 rounded-lg border border-[var(--border)] bg-[var(--muted)]/50 p-3 text-xs sm:grid-cols-2">
            <div>
              <dt className="text-[var(--muted-fg)]">Uses counted</dt>
              <dd className="font-medium">{canary.fires}</dd>
            </div>
            <div>
              <dt className="text-[var(--muted-fg)]">Last fired</dt>
              <dd className="font-medium">{formatDateTime(canary.last_fired_at)}</dd>
            </div>
            <div>
              <dt className="text-[var(--muted-fg)]">Armed at</dt>
              <dd className="font-medium">{formatDateTime(canary.armed_at)}</dd>
            </div>
            <div>
              <dt className="text-[var(--muted-fg)]">Created at</dt>
              <dd className="font-medium">{formatDateTime(canary.created_at)}</dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-[var(--muted-fg)]">Last seen origin</dt>
              <dd className="font-medium">
                {originParts.length > 0 ? originParts.join(" · ") : "Nothing recorded"}
                {canary.last_use?.address_withheld && (
                  <span className="ml-2 text-[var(--muted-fg)]">
                    · Client address withheld (
                    <Link to="/settings" className="underline text-[var(--accent)]">
                      Settings
                    </Link>
                    )
                  </span>
                )}
              </dd>
            </div>
          </dl>

          {isRevoked ? (
            <Alert variant="info">
              This canary is permanently revoked and can no longer be edited or armed again.
            </Alert>
          ) : (
            <form onSubmit={(e) => void handleSave(e)} noValidate className="space-y-4">
              {serverError && <Alert variant="danger">{serverError}</Alert>}
              {saveNotice && <Alert variant="success">{saveNotice}</Alert>}

              <div className="space-y-1.5">
                <Label htmlFor="edit-canary-planted">Planted location</Label>
                <Input
                  id="edit-canary-planted"
                  value={planted}
                  onChange={(e) => setPlanted(e.target.value)}
                  maxLength={200}
                  aria-invalid={errors.planted ? "true" : undefined}
                />
                {errors.planted && (
                  <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                    {errors.planted}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="edit-canary-tags">Tags</Label>
                <Input
                  id="edit-canary-tags"
                  value={tagsRaw}
                  onChange={(e) => setTagsRaw(e.target.value)}
                  placeholder="team:sec, prod"
                  aria-invalid={errors.tags ? "true" : undefined}
                />
                <p className="text-xs text-[var(--muted-fg)]">
                  Comma or space separated. Clear to remove all tags.
                </p>
                {errors.tags && (
                  <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                    {errors.tags}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="edit-canary-ignore">Ignore list</Label>
                <Input
                  id="edit-canary-ignore"
                  value={ignoreRaw}
                  onChange={(e) => setIgnoreRaw(e.target.value)}
                  placeholder="198.51.100.0/24"
                  aria-invalid={errors.ignore ? "true" : undefined}
                />
                <p className="text-xs text-[var(--muted-fg)]">
                  Scanner IPs or CIDRs whose requests do not fire this canary. Clear to remove all.
                </p>
                {errors.ignore && (
                  <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                    {errors.ignore}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-[var(--danger)]"
                  onClick={() => setRevokeConfirmOpen((v) => !v)}
                >
                  <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                  Revoke permanently…
                </Button>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
                    Close
                  </Button>
                  <Button type="submit" disabled={busy}>
                    {busy ? "Saving…" : "Save changes"}
                  </Button>
                </div>
              </div>
            </form>
          )}

          {revokeConfirmOpen && !isRevoked && (
            <div className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-bg)] p-3 space-y-3">
              <p className="text-xs font-medium text-[var(--danger)]">
                Revoking permanently retires this canary. Future uses will answer as revoked and will
                not alert. Type <code className="font-mono">{expectedRevokeLabel}</code> to confirm.
              </p>
              {revokeError && <Alert variant="danger">{revokeError}</Alert>}
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  aria-label="Confirm canary identifier to revoke"
                  value={revokeTyped}
                  onChange={(e) => setRevokeTyped(e.target.value)}
                  placeholder={expectedRevokeLabel}
                  className="max-w-xs"
                />
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  disabled={revokeBusy}
                  onClick={() => void handleRevoke()}
                >
                  {revokeBusy ? "Revoking…" : "Confirm revoke"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface ResetCanaryDialogProps {
  canary: Canary | null;
  incident?: Incident;
  onClose: () => void;
  onConfirm: (id: string) => Promise<void>;
}

export function ResetCanaryDialog({
  canary,
  incident,
  onClose,
  onConfirm,
}: ResetCanaryDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [canary]);

  if (!canary) return null;

  const handleConfirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(canary.id);
      onClose();
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Failed to reset canary.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
    >
      <DialogContent data-testid="reset-canary-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>Arm {canary.name || canary.planted} again?</span>
          </DialogTitle>
          <DialogDescription>
            Confirm that nobody else can still read where this canary is planted.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 space-y-3 text-sm">
          {error && <Alert variant="danger">{error}</Alert>}
          <ul className="list-disc pl-5 space-y-1 text-xs text-[var(--muted-fg)]">
            <li>Its next use will immediately raise a critical alert.</li>
            <li>Recorded history (fires, last fired timestamp, and last origin) stays intact.</li>
            {incident && incident.state !== "resolved" && (
              <li>
                Incident #{incident.id} stays open; resolve it separately on the incident page.
              </li>
            )}
          </ul>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="button" onClick={() => void handleConfirm()} disabled={busy}>
              {busy ? "Arming…" : "Arm canary again"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
