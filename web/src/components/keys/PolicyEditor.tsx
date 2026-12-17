import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Plus,
  RefreshCw,
  Save,
  Shield,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../../api/client.ts";
import type { components } from "../../api/types.ts";
import { useAuth } from "../../auth/AuthProvider.tsx";
import {
  appendCidrToDraftText,
  buildPolicyFromDraft,
  canonicalPolicyJSON,
  DETECTION_RULES,
  isCidrCovered,
  parsePolicyToDraft,
  type PolicyDraft,
  type WirePolicy,
} from "../../lib/policyBuilder.ts";
import { Alert } from "../ui/alert.tsx";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";

type Key = components["schemas"]["Key"];
type KeyPlaces = components["schemas"]["KeyPlaces"];
type KeyClients = components["schemas"]["KeyClients"];
type PolicyPreview = components["schemas"]["PolicyPreview"];
type GeoIP = components["schemas"]["GeoIP"];

interface SuggestedNetwork {
  cidr: string;
  requests: number;
  label: string;
}

const LEARNING_PRESETS = [
  { label: "Install default", value: "" },
  { label: "None (0s)", value: "0s" },
  { label: "3 days", value: "3d" },
  { label: "7 days", value: "7d" },
  { label: "14 days", value: "14d" },
] as const;

export function PolicyEditor({
  keyData,
  metered,
  places,
  clients,
  suspectNetworks,
  exposeClientAddresses,
  geoip,
  onSaved,
  onReloadRequested,
}: {
  keyData: Key;
  metered: boolean;
  places?: KeyPlaces;
  clients?: KeyClients;
  suspectNetworks: Set<string>;
  exposeClientAddresses: boolean;
  geoip?: GeoIP;
  onSaved: (updated: Key) => void;
  onReloadRequested: () => Promise<Key | undefined>;
}) {
  const { api } = useAuth();

  const initialParsed = useMemo(() => parsePolicyToDraft(keyData.policy), [keyData.policy]);
  const [baseRevision, setBaseRevision] = useState(keyData.revision ?? "");
  const [basePolicyCanonical, setBasePolicyCanonical] = useState(() =>
    canonicalPolicyJSON(
      (keyData.policy && typeof keyData.policy === "object" && !Array.isArray(keyData.policy)
        ? keyData.policy
        : {}) as WirePolicy,
    ),
  );
  const [draft, setDraft] = useState<PolicyDraft>(initialParsed.draft);
  const [preservedUnknown, setPreservedUnknown] = useState<Record<string, unknown>>(
    initialParsed.preservedUnknown,
  );
  const [hasUnknownFields, setHasUnknownFields] = useState(initialParsed.hasUnknownFields);

  const [preview, setPreview] = useState<PolicyPreview | null>(null);
  const [previewCanonical, setPreviewCanonical] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [reloading, setReloading] = useState(false);

  const built = useMemo(
    () => buildPolicyFromDraft(draft, preservedUnknown),
    [draft, preservedUnknown],
  );
  const draftCanonical = useMemo(() => canonicalPolicyJSON(built.policy), [built.policy]);
  const hasValidationErrors = Object.keys(built.errors).length > 0;
  const isDirty = draftCanonical !== basePolicyCanonical;
  const keyRevoked = keyData.status === "revoked";
  const keyEditable = !keyRevoked && keyData.kind !== "canary";

  // Track which key ID we are initialized for so switching keys always resets cleanly.
  const loadedKeyIdRef = useRef(keyData.id);
  useEffect(() => {
    const serverParsed = parsePolicyToDraft(keyData.policy);
    const serverCanonical = canonicalPolicyJSON(
      (keyData.policy && typeof keyData.policy === "object" && !Array.isArray(keyData.policy)
        ? keyData.policy
        : {}) as WirePolicy,
    );
    const keyChanged = loadedKeyIdRef.current !== keyData.id;
    loadedKeyIdRef.current = keyData.id;

    if (keyChanged || (!isDirty && serverCanonical !== basePolicyCanonical)) {
      setDraft(serverParsed.draft);
      setPreservedUnknown(serverParsed.preservedUnknown);
      setHasUnknownFields(serverParsed.hasUnknownFields);
      setBaseRevision(keyData.revision ?? "");
      setBasePolicyCanonical(serverCanonical);
      setConflictError(null);
      setSaveError(null);
      setPreview(null);
      setPreviewCanonical(null);
    } else if (!isDirty && (keyData.revision ?? "") !== baseRevision) {
      setBaseRevision(keyData.revision ?? "");
    }
  }, [keyData, isDirty, basePolicyCanonical, baseRevision]);

  const staleElsewhere =
    isDirty && (keyData.revision ?? "") !== "" && baseRevision !== "" && keyData.revision !== baseRevision;

  const previewRequestSeq = useRef(0);
  const runPreview = useCallback(
    async (policyToPreview: WirePolicy, canonical: string) => {
      const seq = ++previewRequestSeq.current;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const res = await api.v1.post("/admin/v1/keys/{id}/policy-preview", {
          path: { id: keyData.id },
          body: { policy: policyToPreview },
        });
        if (seq !== previewRequestSeq.current) return;
        setPreview(res);
        setPreviewCanonical(canonical);
      } catch (err) {
        if (seq !== previewRequestSeq.current) return;
        setPreviewError(err instanceof ApiError ? err.message : "Failed to run policy preview.");
      } finally {
        if (seq === previewRequestSeq.current) {
          setPreviewLoading(false);
        }
      }
    },
    [api, keyData.id],
  );

  // Auto-refresh debounced 7-day policy preview whenever a valid draft changes.
  useEffect(() => {
    if (!keyEditable || hasValidationErrors || !isDirty) {
      if (!isDirty) {
        setPreview(null);
        setPreviewCanonical(null);
        setPreviewError(null);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      void runPreview(built.policy, draftCanonical);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [keyEditable, hasValidationErrors, isDirty, built.policy, draftCanonical, runPreview]);

  // Observed network suggestions when expose_client_addresses is enabled.
  const { suggestions, omittedSuspectCount } = useMemo(() => {
    if (!exposeClientAddresses) {
      return { suggestions: [] as SuggestedNetwork[], omittedSuspectCount: 0 };
    }
    const currentAllowed = draft.allowedCidrs
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const out: SuggestedNetwork[] = [];
    const seen = new Set<string>();
    let suspectCount = 0;

    for (const p of places?.places ?? []) {
      if (p.kind !== "network" || p.other || p.requests <= 0) continue;
      if (suspectNetworks.has(p.value)) {
        suspectCount++;
        continue;
      }
      if (!seen.has(p.value) && !isCidrCovered(p.value, currentAllowed)) {
        seen.add(p.value);
        out.push({
          cidr: p.value,
          requests: p.requests,
          label: `${p.value} (${p.requests} forwarded)`,
        });
      }
    }

    for (const cl of clients?.clients ?? []) {
      if (cl.requests <= 0) continue;
      const ip = cl.address;
      const alreadyCoveredByPlace = Array.from(seen).some((net) => isCidrCovered(ip, [net]));
      const isSuspect = Array.from(suspectNetworks).some((net) => isCidrCovered(ip, [net]));
      if (isSuspect) continue;
      if (!alreadyCoveredByPlace && !isCidrCovered(ip, currentAllowed)) {
        const normalized = ip.includes(":") ? `${ip}/128` : `${ip}/32`;
        if (!seen.has(normalized)) {
          seen.add(normalized);
          out.push({
            cidr: normalized,
            requests: cl.requests,
            label: `${normalized} (${cl.requests} forwarded)`,
          });
        }
      }
    }

    return { suggestions: out.slice(0, 8), omittedSuspectCount: suspectCount };
  }, [exposeClientAddresses, places, clients, suspectNetworks, draft.allowedCidrs]);

  const syncDraftFromKey = useCallback((sourceKey: Key) => {
    const latest = parsePolicyToDraft(sourceKey.policy);
    const serverCanonical = canonicalPolicyJSON(
      (sourceKey.policy && typeof sourceKey.policy === "object" && !Array.isArray(sourceKey.policy)
        ? sourceKey.policy
        : {}) as WirePolicy,
    );
    setDraft(latest.draft);
    setPreservedUnknown(latest.preservedUnknown);
    setHasUnknownFields(latest.hasUnknownFields);
    setBaseRevision(sourceKey.revision ?? "");
    setBasePolicyCanonical(serverCanonical);
    setConflictError(null);
    setSaveError(null);
    setSavedSuccess(false);
    setPreview(null);
    setPreviewCanonical(null);
  }, []);

  const handleResetDraft = useCallback(() => {
    syncDraftFromKey(keyData);
  }, [keyData, syncDraftFromKey]);

  const reloadFromServerAndReset = async () => {
    setReloading(true);
    try {
      const refetched = await onReloadRequested();
      syncDraftFromKey(refetched ?? keyData);
    } finally {
      setReloading(false);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!keyEditable || hasValidationErrors) return;

    setSaving(true);
    setSaveError(null);
    setConflictError(null);
    setSavedSuccess(false);

    try {
      const updated = await api.v1.patch("/admin/v1/keys/{id}", {
        path: { id: keyData.id },
        body: {
          policy: built.policy,
          if_revision: baseRevision || undefined,
        },
      });
      const updatedCanonical = canonicalPolicyJSON(
        (updated.policy && typeof updated.policy === "object" && !Array.isArray(updated.policy)
          ? updated.policy
          : {}) as WirePolicy,
      );
      setBaseRevision(updated.revision ?? "");
      setBasePolicyCanonical(updatedCanonical);
      setSavedSuccess(true);
      setPreview(null);
      setPreviewCanonical(null);
      onSaved(updated);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 409 || err.code === "conflict")) {
        setConflictError(
          "Another update landed on this key after you opened the policy editor (409 Conflict). Reload the latest policy before saving so earlier edits are not overwritten.",
        );
      } else {
        setSaveError(err instanceof ApiError ? err.message : "Failed to save policy.");
      }
    } finally {
      setSaving(false);
    }
  };

  const updateField = <K extends Exclude<keyof PolicyDraft, "detect">>(
    field: K,
    value: string,
  ) => {
    setSavedSuccess(false);
    setDraft((prev) => ({ ...prev, [field]: value }));
  };

  const unmeteredPolicyBlocked =
    !metered &&
    Boolean(
      built.policy.daily_cap_micro ||
        built.policy.monthly_cap_micro ||
        (built.policy.allowed_models && built.policy.allowed_models.length > 0),
    );

  return (
    <Card id="policy" data-testid="policy-editor-card" className="scroll-mt-20">
      <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Shield className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>Policy &amp; 7-Day Preview</span>
          </CardTitle>
          <CardDescription>
            Lock this key to specific networks, countries, models, paths, spend caps, and
            detection rules. Draft changes are simulated against the last 7 days of forwarded
            traffic before saving.
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted-fg)]">
          <span>Policy v{keyData.policy_version}</span>
          {baseRevision && (
            <span
              className="max-w-[12rem] truncate font-mono"
              title={`Revision ${baseRevision}`}
              data-testid="policy-revision-badge"
            >
              rev {baseRevision.slice(0, 8)}
            </span>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-5">
        {keyRevoked && (
          <Alert variant="warn">
            This key has been revoked and its policy can no longer be edited.
          </Alert>
        )}

        {hasUnknownFields && (
          <Alert variant="warn">
            This policy contains fields from a newer policy format. Unrecognized fields are
            preserved when saving.
          </Alert>
        )}

        {conflictError && (
          <Alert
            variant="danger"
            className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
            data-testid="policy-conflict-alert"
          >
            <div className="space-y-1">
              <p className="font-semibold">Policy edit conflict (409)</p>
              <p className="text-xs">{conflictError}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void reloadFromServerAndReset()}
              disabled={reloading}
              data-testid="policy-conflict-reload"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {reloading ? "Reloading…" : "Reload latest policy"}
            </Button>
          </Alert>
        )}

        {staleElsewhere && !conflictError && (
          <Alert
            variant="warn"
            className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
            data-testid="policy-stale-warning"
          >
            <p className="text-xs">
              This key&apos;s policy or expiry was updated elsewhere while you were editing. Your
              unsaved draft is preserved.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleResetDraft}
            >
              Reload latest
            </Button>
          </Alert>
        )}

        {savedSuccess && (
          <Alert variant="success" data-testid="policy-saved-alert">
            Policy saved (revision <code className="font-mono">{baseRevision}</code>). Enforced
            from the next request.
          </Alert>
        )}

        {saveError && (
          <Alert variant="danger" data-testid="policy-save-error">
            {saveError}
          </Alert>
        )}

        {unmeteredPolicyBlocked && (
          <Alert variant="danger">
            This key uses a generic (unmetered) upstream. Setting spend caps or allowed models
            will refuse every request with <code>403 unmetered_request</code>.
          </Alert>
        )}

        <form onSubmit={(e) => void handleSave(e)} className="space-y-6">
          {/* Network & Country Locks */}
          <section className="space-y-3 rounded-lg border border-[var(--border)] p-4">
            <h3 className="text-sm font-semibold">Where it may be used from</h3>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="policy-allowed-cidrs">Allowed networks (CIDRs or IPs)</Label>
                <textarea
                  id="policy-allowed-cidrs"
                  rows={3}
                  disabled={!keyEditable}
                  className="w-full rounded-md border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-sm font-mono text-[var(--fg)] placeholder:text-[var(--placeholder)] placeholder:italic focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)] disabled:opacity-50"
                  placeholder={"e.g. 203.0.113.0/24\n198.51.100.10"}
                  value={draft.allowedCidrs}
                  onChange={(e) => updateField("allowedCidrs", e.target.value)}
                  aria-invalid={Boolean(built.errors.allowedCidrs)}
                />
                {built.errors.allowedCidrs ? (
                  <p className="text-xs text-[var(--danger)]">{built.errors.allowedCidrs}</p>
                ) : (
                  <p className="text-xs text-[var(--muted-fg)]">
                    One CIDR or IP per line (empty allows any address).
                  </p>
                )}

                {exposeClientAddresses ? (
                  <div
                    className="space-y-1.5 pt-1"
                    data-testid="observed-network-suggestions"
                  >
                    {suggestions.length > 0 && (
                      <>
                        <p className="text-xs font-medium text-[var(--muted-fg)]">
                          Observed forwarded networks — click to allow:
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {suggestions.map((s) => (
                            <Button
                              key={s.cidr}
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={!keyEditable}
                              data-testid={`suggest-cidr-${s.cidr}`}
                              onClick={() =>
                                updateField(
                                  "allowedCidrs",
                                  appendCidrToDraftText(draft.allowedCidrs, s.cidr),
                                )
                              }
                            >
                              <Plus className="h-3 w-3" aria-hidden="true" />
                              Allow {s.label}
                            </Button>
                          ))}
                        </div>
                      </>
                    )}
                    {omittedSuspectCount > 0 && (
                      <p className="text-xs text-[var(--warn)]">
                        {omittedSuspectCount} observed network
                        {omittedSuspectCount === 1 ? " was" : "s were"} withheld from suggestions
                        because an incident flagged them.
                      </p>
                    )}
                  </div>
                ) : (
                  <p
                    className="text-xs text-[var(--muted-fg)] pt-1"
                    data-testid="suggestions-disabled-prompt"
                  >
                    Turn on <strong className="font-semibold">Expose client addresses</strong> in{" "}
                    <Link to="/settings" className="text-[var(--accent)] underline">
                      Settings
                    </Link>{" "}
                    for one-click observed network suggestions.
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="policy-allowed-countries">Allowed countries (ISO 3166-1)</Label>
                <Input
                  id="policy-allowed-countries"
                  disabled={!keyEditable}
                  placeholder="e.g. US, DE"
                  value={draft.allowedCountries}
                  onChange={(e) => updateField("allowedCountries", e.target.value)}
                  aria-invalid={Boolean(built.errors.allowedCountries)}
                />
                {built.errors.allowedCountries ? (
                  <p className="text-xs text-[var(--danger)]">{built.errors.allowedCountries}</p>
                ) : (
                  <p className="text-xs text-[var(--muted-fg)]">
                    Two-letter country codes, comma or space separated.
                  </p>
                )}
                {geoip && !geoip.country && (
                  <Alert variant="warn" className="text-xs py-2">
                    Country GeoIP database is not loaded. A country lock refuses all addresses
                    until loaded.{" "}
                    <Link to="/settings/geoip" className="font-medium text-[var(--accent)] underline">
                      Download GeoIP
                    </Link>
                  </Alert>
                )}
              </div>
            </div>
          </section>

          {/* Spend Caps & Soft Budgets */}
          <section className="space-y-3 rounded-lg border border-[var(--border)] p-4">
            <h3 className="text-sm font-semibold">Spend caps &amp; soft budgets</h3>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label htmlFor="policy-daily-cap">Daily cap (USD)</Label>
                <Input
                  id="policy-daily-cap"
                  inputMode="decimal"
                  disabled={!keyEditable}
                  placeholder="No cap"
                  value={draft.dailyCapDollars}
                  onChange={(e) => updateField("dailyCapDollars", e.target.value)}
                  aria-invalid={Boolean(built.errors.dailyCapDollars)}
                />
                {built.errors.dailyCapDollars && (
                  <p className="text-xs text-[var(--danger)]">{built.errors.dailyCapDollars}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="policy-monthly-cap">Monthly cap (USD)</Label>
                <Input
                  id="policy-monthly-cap"
                  inputMode="decimal"
                  disabled={!keyEditable}
                  placeholder="No cap"
                  value={draft.monthlyCapDollars}
                  onChange={(e) => updateField("monthlyCapDollars", e.target.value)}
                  aria-invalid={Boolean(built.errors.monthlyCapDollars)}
                />
                {built.errors.monthlyCapDollars && (
                  <p className="text-xs text-[var(--danger)]">{built.errors.monthlyCapDollars}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="policy-daily-budget">Daily soft budget (USD)</Label>
                <Input
                  id="policy-daily-budget"
                  inputMode="decimal"
                  disabled={!keyEditable}
                  placeholder="None"
                  value={draft.dailyBudgetDollars}
                  onChange={(e) => updateField("dailyBudgetDollars", e.target.value)}
                  aria-invalid={Boolean(built.errors.dailyBudgetDollars)}
                />
                {built.errors.dailyBudgetDollars && (
                  <p className="text-xs text-[var(--danger)]">{built.errors.dailyBudgetDollars}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="policy-monthly-budget">Monthly soft budget (USD)</Label>
                <Input
                  id="policy-monthly-budget"
                  inputMode="decimal"
                  disabled={!keyEditable}
                  placeholder="None"
                  value={draft.monthlyBudgetDollars}
                  onChange={(e) => updateField("monthlyBudgetDollars", e.target.value)}
                  aria-invalid={Boolean(built.errors.monthlyBudgetDollars)}
                />
                {built.errors.monthlyBudgetDollars && (
                  <p className="text-xs text-[var(--danger)]">
                    {built.errors.monthlyBudgetDollars}
                  </p>
                )}
              </div>
            </div>

            <div className="space-y-1.5 max-w-md">
              <Label htmlFor="policy-soft-percents">Soft budget warning thresholds (%)</Label>
              <Input
                id="policy-soft-percents"
                disabled={!keyEditable}
                placeholder="Install defaults (e.g. 50, 80, 100)"
                value={draft.softBudgetPercents}
                onChange={(e) => updateField("softBudgetPercents", e.target.value)}
                aria-invalid={Boolean(built.errors.softBudgetPercents)}
              />
              {built.errors.softBudgetPercents ? (
                <p className="text-xs text-[var(--danger)]">{built.errors.softBudgetPercents}</p>
              ) : (
                <p className="text-xs text-[var(--muted-fg)]">
                  Strictly rising percentages from 1 to 1000. Leave empty to use install defaults.
                </p>
              )}
            </div>
          </section>

          {/* Models, Paths & RPM */}
          <section className="space-y-3 rounded-lg border border-[var(--border)] p-4">
            <h3 className="text-sm font-semibold">Models, routes &amp; rate limit</h3>

            <div className="grid gap-4 md:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="policy-allowed-models">Allowed models</Label>
                <textarea
                  id="policy-allowed-models"
                  rows={3}
                  disabled={!keyEditable}
                  className="w-full rounded-md border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-sm font-mono text-[var(--fg)] placeholder:text-[var(--placeholder)] placeholder:italic focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)] disabled:opacity-50"
                  placeholder={"e.g. gpt-4o-mini\ngpt-4.1*"}
                  value={draft.allowedModels}
                  onChange={(e) => updateField("allowedModels", e.target.value)}
                  aria-invalid={Boolean(built.errors.allowedModels)}
                />
                {built.errors.allowedModels ? (
                  <p className="text-xs text-[var(--danger)]">{built.errors.allowedModels}</p>
                ) : (
                  <p className="text-xs text-[var(--muted-fg)]">
                    Exact model IDs or trailing <code>*</code> prefixes. Leave empty for any model.
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="policy-allowed-paths">Allowed paths</Label>
                <textarea
                  id="policy-allowed-paths"
                  rows={3}
                  disabled={!keyEditable}
                  className="w-full rounded-md border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-sm font-mono text-[var(--fg)] placeholder:text-[var(--placeholder)] placeholder:italic focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)] disabled:opacity-50"
                  placeholder={"e.g. POST /v1/chat/completions\nGET /v1/models"}
                  value={draft.allowedPaths}
                  onChange={(e) => updateField("allowedPaths", e.target.value)}
                  aria-invalid={Boolean(built.errors.allowedPaths)}
                />
                {built.errors.allowedPaths ? (
                  <p className="text-xs text-[var(--danger)]">{built.errors.allowedPaths}</p>
                ) : (
                  <p className="text-xs text-[var(--muted-fg)]">
                    <code>METHOD /path</code> rules replacing the upstream&apos;s allowlist.
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="policy-rpm-limit">Requests per minute (RPM)</Label>
                <Input
                  id="policy-rpm-limit"
                  inputMode="numeric"
                  disabled={!keyEditable}
                  placeholder="No limit"
                  value={draft.rpmLimit}
                  onChange={(e) => updateField("rpmLimit", e.target.value)}
                  aria-invalid={Boolean(built.errors.rpmLimit)}
                />
                {built.errors.rpmLimit ? (
                  <p className="text-xs text-[var(--danger)]">{built.errors.rpmLimit}</p>
                ) : (
                  <p className="text-xs text-[var(--muted-fg)]">
                    Requests past this limit get <code>429 rate_limited</code>.
                  </p>
                )}
              </div>
            </div>
          </section>

          {/* Learning Period & Detection Rules */}
          <section className="space-y-4 rounded-lg border border-[var(--border)] p-4">
            <h3 className="text-sm font-semibold">Baseline learning &amp; detection rules</h3>

            <div className="space-y-2 max-w-xl">
              <Label htmlFor="policy-learning-period">Learning period override</Label>
              <Input
                id="policy-learning-period"
                disabled={!keyEditable}
                placeholder="Install default (leave blank)"
                value={draft.learningPeriod}
                onChange={(e) => updateField("learningPeriod", e.target.value)}
                aria-invalid={Boolean(built.errors.learningPeriod)}
              />
              <div className="flex flex-wrap gap-1.5">
                {LEARNING_PRESETS.map((preset) => (
                  <Button
                    key={preset.label}
                    type="button"
                    size="sm"
                    variant={draft.learningPeriod === preset.value ? "secondary" : "outline"}
                    disabled={!keyEditable}
                    onClick={() => updateField("learningPeriod", preset.value)}
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
              {built.errors.learningPeriod && (
                <p className="text-xs text-[var(--danger)]">{built.errors.learningPeriod}</p>
              )}
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium text-[var(--muted-fg)]">
                Enabled anomaly &amp; leak detection rules for this key:
              </p>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {DETECTION_RULES.map((rule) => (
                  <label
                    key={rule.id}
                    className="flex items-start gap-2.5 rounded-md border border-[var(--border)] px-3 py-2 text-xs cursor-pointer"
                  >
                    <Checkbox
                      checked={draft.detect[rule.id]}
                      disabled={!keyEditable}
                      onCheckedChange={(checked) => {
                        setSavedSuccess(false);
                        setDraft((prev) => ({
                          ...prev,
                          detect: { ...prev.detect, [rule.id]: checked === true },
                        }));
                      }}
                    />
                    <span className="space-y-0.5">
                      <span className="block font-medium text-[var(--fg)]">{rule.label}</span>
                      <span className="block text-[var(--muted-fg)]">{rule.description}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </section>

          {/* Live 7-day Policy Preview */}
          <section
            className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--muted)]/30 p-4"
            data-testid="policy-preview-panel"
          >
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h3 className="text-sm font-semibold">7-Day Policy Preview</h3>
                <p className="text-xs text-[var(--muted-fg)]">
                  Checks forwarded requests from the last 7 days that this draft policy would
                  refuse.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!keyEditable || hasValidationErrors || previewLoading}
                onClick={() => void runPreview(built.policy, draftCanonical)}
                data-testid="policy-preview-button"
              >
                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                {previewLoading ? "Previewing…" : "Preview 7-day impact"}
              </Button>
            </div>

            {previewError && <Alert variant="danger">{previewError}</Alert>}

            {!isDirty && previewCanonical === null && !previewLoading && (
              <p className="text-xs text-[var(--muted-fg)]">
                Edit any policy field above or click Preview to simulate against recent traffic.
              </p>
            )}

            {previewLoading && (
              <p className="text-xs text-[var(--muted-fg)]" data-testid="policy-preview-loading">
                Simulating draft policy against the last 7 days of forwarded traffic…
              </p>
            )}

            {!previewLoading && preview && previewCanonical === draftCanonical && (
              <>
                {preview.requests === 0 ? (
                  <Alert
                    variant="success"
                    className="flex items-center gap-2"
                    data-testid="policy-preview-clean"
                  >
                    <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>
                      Safe: 0 forwarded requests from the last 7 days would be refused by this
                      policy.
                    </span>
                  </Alert>
                ) : (
                  <Alert
                    variant="warn"
                    className="space-y-2.5"
                    data-testid="policy-preview-warning"
                  >
                    <div className="flex items-start gap-2 font-semibold">
                      <AlertTriangle
                        className="h-4 w-4 shrink-0 mt-0.5 text-[var(--warn)]"
                        aria-hidden="true"
                      />
                      <span>
                        This draft policy would refuse{" "}
                        {preview.partial ? "at least " : ""}
                        {preview.requests} forwarded request
                        {preview.requests === 1 ? "" : "s"} from the last 7 days
                      </span>
                    </div>

                    <ul className="space-y-1.5 text-xs">
                      {preview.refused.map((item, idx) => (
                        <li
                          key={`${item.code}-${item.model ?? ""}-${item.operation ?? ""}-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--warn)]/30 bg-[var(--card)]/70 px-2.5 py-1.5"
                        >
                          <div className="space-y-0.5">
                            <span className="font-medium">
                              {item.requests} ×{" "}
                              {item.model ? (
                                <>
                                  model <code>{item.model}</code>
                                </>
                              ) : item.operation ? (
                                <code>{item.operation}</code>
                              ) : (
                                "unpriced/unidentified request"
                              )}
                            </span>
                            <span className="ml-2 font-mono text-[var(--danger)]">
                              403 {item.code}
                            </span>
                          </div>

                          <div className="flex items-center gap-2">
                            {item.code === "unknown_model_price" && (
                              <Link
                                to="/pricing"
                                className="font-medium text-[var(--accent)] underline"
                              >
                                Set price in Pricing
                              </Link>
                            )}
                            {item.code === "model_not_allowed" && item.model && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  const existing = draft.allowedModels.trim();
                                  updateField(
                                    "allowedModels",
                                    existing ? `${existing}\n${item.model}` : item.model!,
                                  );
                                }}
                              >
                                + Allow {item.model}
                              </Button>
                            )}
                            {item.code === "path_not_allowed" && item.operation && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => {
                                  const existing = draft.allowedPaths.trim();
                                  updateField(
                                    "allowedPaths",
                                    existing ? `${existing}\n${item.operation}` : item.operation!,
                                  );
                                }}
                              >
                                + Allow {item.operation}
                              </Button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </Alert>
                )}
              </>
            )}
          </section>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="text-xs text-[var(--muted-fg)]">
              {isDirty ? "Unsaved policy changes" : "Policy matches stored state"}
            </div>
            <div className="flex items-center gap-2">
              {isDirty && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleResetDraft}
                  disabled={saving}
                >
                  Discard changes
                </Button>
              )}
              <Button
                type="submit"
                disabled={!keyEditable || hasValidationErrors || !isDirty || saving}
                variant={
                  preview && preview.requests > 0 && previewCanonical === draftCanonical
                    ? "danger"
                    : "primary"
                }
                data-testid="policy-save-button"
              >
                <Save className="h-4 w-4" aria-hidden="true" />
                {saving ? "Saving policy…" : "Save policy"}
              </Button>
            </div>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
