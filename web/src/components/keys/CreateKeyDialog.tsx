import { ChevronDown, ChevronRight, KeyRound, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../../api/client.ts";
import type { components } from "../../api/types.ts";
import { useAuth } from "../../auth/AuthProvider.tsx";
import {
  buildPolicyFromDraft,
  dollarsToMicro,
  formatDurationSeconds,
  parsePolicyToDraft,
  parseTagsInput,
  validateKeyName,
  type PolicyDraft,
} from "../../lib/policyBuilder.ts";
import { Alert } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";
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

type Upstream = components["schemas"]["Upstream"];
type Settings = components["schemas"]["Settings"];
type CreatedKey = components["schemas"]["CreatedKey"];

const TTL_PRESETS = [
  { value: "default", label: "Install default", seconds: 0 },
  { value: "1d", label: "1 day", seconds: 86_400 },
  { value: "7d", label: "7 days", seconds: 7 * 86_400 },
  { value: "30d", label: "30 days", seconds: 30 * 86_400 },
  { value: "90d", label: "90 days", seconds: 90 * 86_400 },
  { value: "365d", label: "1 year", seconds: 365 * 86_400 },
  { value: "custom", label: "Custom (days)", seconds: -1 },
] as const;

export interface CreateKeyDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  upstreams: Upstream[];
  settings?: Settings;
  onCreated: (created: CreatedKey, upstream?: Upstream) => void;
}

export function CreateKeyDialog({
  open,
  onOpenChange,
  upstreams,
  settings,
  onCreated,
}: CreateKeyDialogProps) {
  const { api } = useAuth();

  const usableUpstreams = useMemo(
    () => upstreams.filter((u) => (u.credentials?.length ?? 0) > 0),
    [upstreams],
  );

  const [upstreamId, setUpstreamId] = useState("");
  const [credentialId, setCredentialId] = useState("");
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [ttlChoice, setTtlChoice] = useState("default");
  const [customDays, setCustomDays] = useState("30");
  const [dailyCapDollars, setDailyCapDollars] = useState("5.00");
  const [capManuallyEdited, setCapManuallyEdited] = useState(false);

  const [showAdvancedPolicy, setShowAdvancedPolicy] = useState(false);
  const [monthlyCapDollars, setMonthlyCapDollars] = useState("");
  const [allowedCidrs, setAllowedCidrs] = useState("");
  const [allowedCountries, setAllowedCountries] = useState("");
  const [allowedModels, setAllowedModels] = useState("");
  const [rpmLimit, setRpmLimit] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedUpstream = useMemo(
    () => usableUpstreams.find((u) => u.id === upstreamId) ?? usableUpstreams[0],
    [usableUpstreams, upstreamId],
  );
  const credentials = selectedUpstream?.credentials ?? [];
  const selectedCredential =
    credentials.find((c) => c.id === credentialId) ?? credentials[0];
  const isMetered = selectedUpstream ? selectedUpstream.profile !== "generic" : true;

  const wasOpenRef = useRef(false);

  // Reset form cleanly only when dialog transitions from closed -> open.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) {
      // If upstreams finished loading after modal opened and none was selected yet, pick initial upstream once.
      if (!upstreamId && usableUpstreams.length > 0) {
        const preferred =
          usableUpstreams.find((u) => u.profile !== "generic") ?? usableUpstreams[0]!;
        setUpstreamId(preferred.id);
        setCredentialId(preferred.credentials?.[0]?.id ?? "");
        if (!capManuallyEdited) {
          setDailyCapDollars(preferred.profile === "generic" ? "" : "5.00");
        }
      }
      return;
    }
    wasOpenRef.current = true;
    const preferred =
      usableUpstreams.find((u) => u.profile !== "generic") ?? usableUpstreams[0];
    setUpstreamId(preferred?.id ?? "");
    setCredentialId(preferred?.credentials?.[0]?.id ?? "");
    setName("");
    setNote("");
    setTagsRaw("");
    setTtlChoice("default");
    setCustomDays("30");
    setDailyCapDollars(preferred && preferred.profile === "generic" ? "" : "5.00");
    setCapManuallyEdited(false);
    setShowAdvancedPolicy(false);
    setMonthlyCapDollars("");
    setAllowedCidrs("");
    setAllowedCountries("");
    setAllowedModels("");
    setRpmLimit("");
    setError(null);
  }, [open, usableUpstreams, upstreamId, capManuallyEdited]);

  const handleUpstreamChange = (nextUpstreamId: string) => {
    setUpstreamId(nextUpstreamId);
    const next = usableUpstreams.find((u) => u.id === nextUpstreamId);
    setCredentialId(next?.credentials?.[0]?.id ?? "");
    if (!next) return;
    if (next.profile === "generic") {
      setDailyCapDollars("");
      setMonthlyCapDollars("");
      setAllowedModels("");
    } else if (!capManuallyEdited || dailyCapDollars === "") {
      setDailyCapDollars("5.00");
    }
  };

  const defaultTTLLabel = settings
    ? formatDurationSeconds(settings.default_key_ttl_seconds)
    : "90 days";

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedUpstream || !selectedCredential) {
      setError("Select an upstream with an active credential first.");
      return;
    }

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
    if (ttlChoice === "custom") {
      const days = Number(customDays.trim());
      if (!Number.isFinite(days) || days <= 0) {
        setError("Custom expiry must be a positive number of days.");
        return;
      }
      ttlSeconds = Math.round(days * 86_400);
    } else if (ttlChoice !== "default") {
      const preset = TTL_PRESETS.find((p) => p.value === ttlChoice);
      if (preset && preset.seconds > 0) {
        ttlSeconds = preset.seconds;
      }
    }

    if (
      ttlSeconds !== undefined &&
      settings?.max_key_lifetime_seconds &&
      ttlSeconds > settings.max_key_lifetime_seconds
    ) {
      setError(
        `Expiry exceeds maximum key lifetime (${formatDurationSeconds(settings.max_key_lifetime_seconds)}).`,
      );
      return;
    }

    const { draft: baseDraft } = parsePolicyToDraft({});
    const draft: PolicyDraft = {
      ...baseDraft,
      dailyCapDollars: isMetered ? dailyCapDollars : "",
      monthlyCapDollars: isMetered ? monthlyCapDollars : "",
      allowedCidrs,
      allowedCountries,
      allowedModels: isMetered ? allowedModels : "",
      rpmLimit,
    };

    if (!isMetered && dailyCapDollars.trim() !== "") {
      const check = dollarsToMicro(dailyCapDollars);
      if (check.error) {
        setError(check.error);
        return;
      }
      setError(
        "Spend caps cannot be set on generic upstreams because kman cannot meter their requests.",
      );
      return;
    }

    const { policy, errors } = buildPolicyFromDraft(draft);
    const firstPolicyErr = Object.values(errors)[0];
    if (firstPolicyErr) {
      setError(firstPolicyErr);
      return;
    }

    setBusy(true);
    try {
      const created = await api.v1.post("/admin/v1/keys", {
        body: {
          upstream: selectedUpstream.id,
          credential:
            (selectedUpstream.credentials?.length ?? 0) > 1
              ? selectedCredential.id
              : undefined,
          name: nameTrim || undefined,
          note: noteTrim || undefined,
          tags: parsedTags.tags.length > 0 ? parsedTags.tags : undefined,
          ttl_seconds: ttlSeconds,
          policy: Object.keys(policy).length > 0 ? policy : undefined,
        },
      });
      onOpenChange(false);
      onCreated(created, selectedUpstream);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Failed to create virtual key.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[min(94vw,42rem)]"
        data-testid="create-key-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>Create virtual key</span>
          </DialogTitle>
          <DialogDescription>
            Issue a virtual key backed by an encrypted upstream credential. Its secret is shown
            once immediately after creation.
          </DialogDescription>
        </DialogHeader>

        {usableUpstreams.length === 0 ? (
          <div className="mt-4 space-y-4">
            <Alert variant="warn">
              No upstreams with credentials are configured yet. Add an upstream and provider
              credential before creating virtual keys.
            </Alert>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button asChild>
                <Link to="/upstreams">Go to Upstreams</Link>
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-4">
            {error && (
              <Alert variant="danger" data-testid="create-key-error">
                {error}
              </Alert>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="create-key-upstream">Upstream</Label>
                <Select
                  value={selectedUpstream?.id ?? ""}
                  onValueChange={handleUpstreamChange}
                >
                  <SelectTrigger id="create-key-upstream" aria-label="Upstream">
                    <SelectValue placeholder="Choose an upstream" />
                  </SelectTrigger>
                  <SelectContent>
                    {usableUpstreams.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.name} ({u.profile})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="create-key-credential">Credential</Label>
                {credentials.length > 1 ? (
                  <Select
                    value={selectedCredential?.id ?? ""}
                    onValueChange={setCredentialId}
                  >
                    <SelectTrigger id="create-key-credential" aria-label="Credential">
                      <SelectValue placeholder="Choose a credential" />
                    </SelectTrigger>
                    <SelectContent>
                      {credentials.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                          {c.last4 ? ` (···${c.last4})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    id="create-key-credential"
                    value={
                      selectedCredential
                        ? `${selectedCredential.name}${selectedCredential.last4 ? ` (···${selectedCredential.last4})` : ""}`
                        : ""
                    }
                    disabled
                    aria-label="Credential"
                  />
                )}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="create-key-name">Key name (optional)</Label>
                <Input
                  id="create-key-name"
                  placeholder="prod-web-app"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <p className="text-xs text-[var(--muted-fg)]">
                  Lowercase letters, digits, <code>.</code>, <code>_</code>, <code>-</code>.
                </p>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="create-key-daily-cap">
                  Daily spend cap (USD)
                </Label>
                <Input
                  id="create-key-daily-cap"
                  type="text"
                  inputMode="decimal"
                  placeholder={isMetered ? "5.00" : "Not metered"}
                  value={dailyCapDollars}
                  disabled={!isMetered}
                  onChange={(e) => {
                    setCapManuallyEdited(true);
                    setDailyCapDollars(e.target.value);
                  }}
                />
                <p className="text-xs text-[var(--muted-fg)]">
                  {isMetered
                    ? "Prefilled to $5.00/day to bound leak cost. Clear for uncapped."
                    : "Generic upstreams are not metered; spend caps would refuse every request."}
                </p>
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="create-key-ttl">Expiry</Label>
                <Select value={ttlChoice} onValueChange={setTtlChoice}>
                  <SelectTrigger id="create-key-ttl" aria-label="Expiry">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TTL_PRESETS.map((p) => (
                      <SelectItem key={p.value} value={p.value}>
                        {p.value === "default"
                          ? `Install default (${defaultTTLLabel})`
                          : p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {ttlChoice === "custom" && (
                  <div className="pt-1">
                    <Input
                      aria-label="Custom expiry days"
                      type="number"
                      min="1"
                      step="1"
                      value={customDays}
                      onChange={(e) => setCustomDays(e.target.value)}
                      placeholder="Days until expiry"
                    />
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="create-key-tags">Tags (optional)</Label>
                <Input
                  id="create-key-tags"
                  placeholder="team:ml, env:prod"
                  value={tagsRaw}
                  onChange={(e) => setTagsRaw(e.target.value)}
                />
                <p className="text-xs text-[var(--muted-fg)]">
                  Comma or space separated labels.
                </p>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="create-key-note">Note (optional)</Label>
              <Input
                id="create-key-note"
                placeholder="Where this key is deployed or who owns it"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>

            <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/40 p-3">
              <button
                type="button"
                className="flex w-full items-center justify-between text-left text-sm font-medium cursor-pointer"
                onClick={() => setShowAdvancedPolicy((v) => !v)}
                aria-expanded={showAdvancedPolicy}
              >
                <span>Optional policy limits</span>
                {showAdvancedPolicy ? (
                  <ChevronDown className="h-4 w-4 text-[var(--muted-fg)]" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-4 w-4 text-[var(--muted-fg)]" aria-hidden="true" />
                )}
              </button>

              {showAdvancedPolicy && (
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="create-key-monthly-cap">Monthly cap (USD)</Label>
                    <Input
                      id="create-key-monthly-cap"
                      type="text"
                      inputMode="decimal"
                      placeholder="100.00"
                      disabled={!isMetered}
                      value={monthlyCapDollars}
                      onChange={(e) => setMonthlyCapDollars(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="create-key-rpm">Requests per minute (RPM)</Label>
                    <Input
                      id="create-key-rpm"
                      type="number"
                      min="1"
                      placeholder="No limit"
                      value={rpmLimit}
                      onChange={(e) => setRpmLimit(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="create-key-cidrs">Allowed CIDRs / IPs</Label>
                    <Input
                      id="create-key-cidrs"
                      placeholder="203.0.113.0/24, 198.51.100.10"
                      value={allowedCidrs}
                      onChange={(e) => setAllowedCidrs(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="create-key-countries">Allowed countries (ISO)</Label>
                    <Input
                      id="create-key-countries"
                      placeholder="US, DE"
                      value={allowedCountries}
                      onChange={(e) => setAllowedCountries(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="create-key-models">Allowed models</Label>
                    <Input
                      id="create-key-models"
                      placeholder="gpt-4o-mini, gpt-4.1*"
                      disabled={!isMetered}
                      value={allowedModels}
                      onChange={(e) => setAllowedModels(e.target.value)}
                    />
                  </div>
                </div>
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
              <Button type="submit" disabled={busy} data-testid="create-key-submit">
                <Plus className="h-4 w-4" aria-hidden="true" />
                {busy ? "Creating key…" : "Create virtual key"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
