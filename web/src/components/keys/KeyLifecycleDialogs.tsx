import { Ban, CheckCircle2, PauseCircle, Pencil, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError } from "../../api/client.ts";
import type { components } from "../../api/types.ts";
import { useAuth } from "../../auth/AuthProvider.tsx";
import {
  formatDurationSeconds,
  parseTagsInput,
  validateKeyName,
} from "../../lib/policyBuilder.ts";
import { Alert } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select.tsx";

type Key = components["schemas"]["Key"];
type RotatedKey = components["schemas"]["RotatedKey"];
type Settings = components["schemas"]["Settings"];

const EXPIRY_CHOICES = [
  { value: "keep", label: "Keep current expiry", seconds: 0 },
  { value: "1d", label: "1 day from now", seconds: 86_400 },
  { value: "7d", label: "7 days from now", seconds: 7 * 86_400 },
  { value: "30d", label: "30 days from now", seconds: 30 * 86_400 },
  { value: "90d", label: "90 days from now", seconds: 90 * 86_400 },
  { value: "180d", label: "180 days from now", seconds: 180 * 86_400 },
  { value: "custom", label: "Custom (days from now)", seconds: -1 },
] as const;

const GRACE_CHOICES = [
  { value: "0", label: "Stop old secret immediately (0s)", seconds: 0 },
  { value: "3600", label: "1 hour grace period", seconds: 3600 },
  { value: "86400", label: "24 hours grace period", seconds: 86_400 },
  { value: "604800", label: "7 days grace period", seconds: 7 * 86_400 },
  { value: "custom", label: "Custom grace period (hours)", seconds: -1 },
] as const;

export function EditKeyMetadataDialog({
  open,
  onOpenChange,
  keyData,
  settings,
  onUpdated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keyData: Key;
  settings?: Settings;
  onUpdated: (updated: Key) => void;
}) {
  const { api } = useAuth();
  const [name, setName] = useState(keyData.name ?? "");
  const [note, setNote] = useState(keyData.note ?? "");
  const [tagsRaw, setTagsRaw] = useState((keyData.tags ?? []).join(", "));
  const [expiryChoice, setExpiryChoice] = useState("keep");
  const [customDays, setCustomDays] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setName(keyData.name ?? "");
    setNote(keyData.note ?? "");
    setTagsRaw((keyData.tags ?? []).join(", "));
    setExpiryChoice("keep");
    setCustomDays("30");
    setError(null);
  }, [open, keyData]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const nameTrim = name.trim();
    const nameErr = validateKeyName(nameTrim);
    if (nameErr) {
      setError(`Key name: ${nameErr}`);
      return;
    }
    const noteTrim = note.trim();
    if (new TextEncoder().encode(noteTrim).length > 1024) {
      setError("Note must be at most 1024 bytes.");
      return;
    }
    const parsedTags = parseTagsInput(tagsRaw);
    if (parsedTags.error) {
      setError(parsedTags.error);
      return;
    }

    let ttlSeconds: number | undefined;
    if (expiryChoice === "custom") {
      const days = Number(customDays.trim());
      if (!Number.isFinite(days) || days <= 0) {
        setError("Custom expiry must be a positive number of days.");
        return;
      }
      ttlSeconds = Math.round(days * 86_400);
    } else if (expiryChoice !== "keep") {
      const choice = EXPIRY_CHOICES.find((c) => c.value === expiryChoice);
      if (choice && choice.seconds > 0) {
        ttlSeconds = choice.seconds;
      }
    }

    if (
      ttlSeconds !== undefined &&
      settings?.max_key_lifetime_seconds &&
      ttlSeconds > settings.max_key_lifetime_seconds
    ) {
      setError(
        `TTL exceeds maximum key lifetime (${formatDurationSeconds(settings.max_key_lifetime_seconds)}).`,
      );
      return;
    }

    setBusy(true);
    try {
      const updated = await api.v1.patch("/admin/v1/keys/{id}", {
        path: { id: keyData.id },
        body: {
          name: nameTrim,
          note: noteTrim,
          tags: parsedTags.tags,
          ...(ttlSeconds !== undefined
            ? { ttl_seconds: ttlSeconds, if_revision: keyData.revision }
            : {}),
        },
      });
      onOpenChange(false);
      onUpdated(updated);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Failed to update key metadata.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="edit-metadata-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Pencil className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <span>Edit key metadata &amp; expiry</span>
          </DialogTitle>
          <DialogDescription>
            Update the label, note, tags, or expiration window for {keyData.name || keyData.id}.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void submit(e)} className="mt-4 space-y-4">
          {error && <Alert variant="danger">{error}</Alert>}

          <div className="space-y-1.5">
            <Label htmlFor="edit-meta-name">Name</Label>
            <Input
              id="edit-meta-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Optional unique name"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-meta-note">Note</Label>
            <Input
              id="edit-meta-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Where this key is deployed"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-meta-tags">Tags</Label>
            <Input
              id="edit-meta-tags"
              value={tagsRaw}
              onChange={(e) => setTagsRaw(e.target.value)}
              placeholder="team:ml, env:prod"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-meta-expiry">Expiry</Label>
            <Select value={expiryChoice} onValueChange={setExpiryChoice}>
              <SelectTrigger id="edit-meta-expiry" aria-label="Expiry">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY_CHOICES.map((c) => (
                  <SelectItem key={c.value} value={c.value}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {expiryChoice === "custom" && (
              <Input
                aria-label="Custom expiry days"
                type="number"
                min="1"
                step="1"
                value={customDays}
                onChange={(e) => setCustomDays(e.target.value)}
              />
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy} data-testid="edit-metadata-submit">
              {busy ? "Saving…" : "Save changes"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DisableKeyDialog({
  open,
  onOpenChange,
  keyData,
  openIncidentId,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keyData: Key;
  openIncidentId?: number;
  onDone: (updated: Key) => void;
}) {
  const { api } = useAuth();
  const [linkIncident, setLinkIncident] = useState(Boolean(openIncidentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setLinkIncident(Boolean(openIncidentId));
      setError(null);
    }
  }, [open, openIncidentId]);

  const confirmDisable = async () => {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.v1.post("/admin/v1/keys/{id}/disable", {
        path: { id: keyData.id },
        body: linkIncident && openIncidentId ? { incident_id: openIncidentId } : {},
      });
      onOpenChange(false);
      onDone(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to disable key.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="disable-key-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PauseCircle className="h-5 w-5 text-[var(--warn)]" aria-hidden="true" />
            <span>Disable {keyData.name || keyData.id}?</span>
          </DialogTitle>
          <DialogDescription>
            Every request using this key will be refused immediately. You can enable it again
            later without changing its secret or policy.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 space-y-4">
          {error && <Alert variant="danger">{error}</Alert>}

          {openIncidentId && (
            <div className="flex items-center gap-2">
              <Checkbox
                id="disable-link-incident"
                checked={linkIncident}
                onCheckedChange={(v) => setLinkIncident(v === true)}
              />
              <Label htmlFor="disable-link-incident" className="font-normal cursor-pointer">
                Record this containment on open incident #{openIncidentId} (keeps incident open)
              </Label>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => void confirmDisable()}
              disabled={busy}
              data-testid="confirm-disable-key"
            >
              {busy ? "Disabling…" : "Disable key"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function EnableKeyDialog({
  open,
  onOpenChange,
  keyData,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keyData: Key;
  onDone: (updated: Key) => void;
}) {
  const { api } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const confirmEnable = async () => {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.v1.post("/admin/v1/keys/{id}/enable", {
        path: { id: keyData.id },
      });
      onOpenChange(false);
      onDone(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to enable key.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="enable-key-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CheckCircle2 className="h-5 w-5 text-[var(--ok)]" aria-hidden="true" />
            <span>Enable {keyData.name || keyData.id}?</span>
          </DialogTitle>
          <DialogDescription>
            Allows requests with this key&apos;s current secret again. If the secret was leaked,
            rotate or revoke the key instead.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 space-y-4">
          {error && <Alert variant="danger">{error}</Alert>}
          {keyData.expired && (
            <Alert variant="warn">
              This key has already passed its expiration date. Enabling clears the disabled flag,
              but requests stay refused until you extend its expiry.
            </Alert>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
              Cancel
            </Button>
            <Button
              onClick={() => void confirmEnable()}
              disabled={busy}
              data-testid="confirm-enable-key"
            >
              {busy ? "Enabling…" : "Enable key"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RotateKeyDialog({
  open,
  onOpenChange,
  keyData,
  openIncidentId,
  onRotated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keyData: Key;
  openIncidentId?: number;
  onRotated: (rotated: RotatedKey) => void;
}) {
  const { api } = useAuth();
  const [graceChoice, setGraceChoice] = useState("0");
  const [customHours, setCustomHours] = useState("12");
  const [resolveIncident, setResolveIncident] = useState(Boolean(openIncidentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setGraceChoice("0");
      setCustomHours("12");
      setResolveIncident(Boolean(openIncidentId));
      setError(null);
    }
  }, [open, openIncidentId]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    let graceSeconds = 0;
    if (graceChoice === "custom") {
      const hours = Number(customHours.trim());
      if (!Number.isFinite(hours) || hours < 0 || hours > 30 * 24) {
        setError("Custom grace period must be between 0 and 720 hours (30 days).");
        return;
      }
      graceSeconds = Math.round(hours * 3600);
    } else {
      graceSeconds = Number.parseInt(graceChoice, 10) || 0;
    }

    setBusy(true);
    try {
      const rotated = await api.v1.post("/admin/v1/keys/{id}/rotate", {
        path: { id: keyData.id },
        body: {
          grace_seconds: graceSeconds > 0 ? graceSeconds : undefined,
          incident_id: resolveIncident && openIncidentId ? openIncidentId : undefined,
        },
      });
      onOpenChange(false);
      onRotated(rotated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to rotate key.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="rotate-key-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RefreshCw className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>Rotate secret for {keyData.name || keyData.id}?</span>
          </DialogTitle>
          <DialogDescription>
            Issues a fresh show-once secret while preserving the key id, policy, spend, and
            history.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void submit(e)} className="mt-4 space-y-4">
          {error && <Alert variant="danger">{error}</Alert>}

          <div className="space-y-1.5">
            <Label htmlFor="rotate-grace-select">Grace period for old secret</Label>
            <Select value={graceChoice} onValueChange={setGraceChoice}>
              <SelectTrigger id="rotate-grace-select" aria-label="Grace period">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {GRACE_CHOICES.map((g) => (
                  <SelectItem key={g.value} value={g.value}>
                    {g.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {graceChoice === "custom" && (
              <Input
                aria-label="Custom grace period hours"
                type="number"
                min="0"
                max="720"
                step="1"
                value={customHours}
                onChange={(e) => setCustomHours(e.target.value)}
              />
            )}
            <p className="text-xs text-[var(--muted-fg)]">
              During a grace period, both the old and new secrets are accepted so apps can roll
              over smoothly. For a suspected leak, stop immediately (0s).
            </p>
          </div>

          {openIncidentId && (
            <div className="flex items-center gap-2">
              <Checkbox
                id="rotate-resolve-incident"
                checked={resolveIncident}
                onCheckedChange={(v) => setResolveIncident(v === true)}
              />
              <Label htmlFor="rotate-resolve-incident" className="font-normal cursor-pointer">
                Resolve open incident #{openIncidentId} as confirmed
              </Label>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant={graceChoice === "0" ? "danger" : "primary"}
              disabled={busy}
              data-testid="confirm-rotate-key"
            >
              {busy ? "Rotating…" : "Rotate key"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RevokeKeyDialog({
  open,
  onOpenChange,
  keyData,
  openIncidentId,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keyData: Key;
  openIncidentId?: number;
  onDone: (updated: Key) => void;
}) {
  const { api } = useAuth();
  const expectedName = keyData.name || keyData.id;
  const [confirmText, setConfirmText] = useState("");
  const [resolveIncident, setResolveIncident] = useState(Boolean(openIncidentId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setConfirmText("");
      setResolveIncident(Boolean(openIncidentId));
      setError(null);
    }
  }, [open, openIncidentId]);

  const matches = confirmText.trim() === expectedName;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!matches) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.v1.post("/admin/v1/keys/{id}/revoke", {
        path: { id: keyData.id },
        body: resolveIncident && openIncidentId ? { incident_id: openIncidentId } : {},
      });
      onOpenChange(false);
      onDone(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to revoke key.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="revoke-key-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-[var(--danger)]">
            <Ban className="h-5 w-5" aria-hidden="true" />
            <span>Revoke {expectedName} permanently?</span>
          </DialogTitle>
          <DialogDescription>
            This ends the virtual key forever and cannot be undone. Spend and audit history remain
            intact, and the upstream credential is untouched.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void submit(e)} className="mt-4 space-y-4">
          {error && <Alert variant="danger">{error}</Alert>}

          {openIncidentId && (
            <div className="flex items-center gap-2">
              <Checkbox
                id="revoke-resolve-incident"
                checked={resolveIncident}
                onCheckedChange={(v) => setResolveIncident(v === true)}
              />
              <Label htmlFor="revoke-resolve-incident" className="font-normal cursor-pointer">
                Resolve open incident #{openIncidentId} as confirmed
              </Label>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="revoke-confirm-input">
              Type <code className="rounded bg-[var(--muted)] px-1.5 py-0.5">{expectedName}</code>{" "}
              to confirm revocation
            </Label>
            <Input
              id="revoke-confirm-input"
              data-testid="revoke-confirm-input"
              autoComplete="off"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={expectedName}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="danger"
              disabled={!matches || busy}
              data-testid="confirm-revoke-key"
            >
              {busy ? "Revoking…" : "Revoke permanently"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
