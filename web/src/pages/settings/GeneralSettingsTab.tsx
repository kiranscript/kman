import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Info,
  Plus,
  RotateCcw,
  Save,
  Shield,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ApiError } from "../../api/client.ts";
import { SYSTEM_STATUS_QUERY_KEY } from "../../api/queryKeys.ts";
import { useAuth } from "../../auth/AuthProvider.tsx";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select.tsx";
import { cn } from "../../lib/cn.ts";
import {
  addSoftBudgetPercent,
  buildSettingsPatch,
  draftFromSettings,
  filterTimeZones,
  formatTimestamp,
  getSupportedTimeZones,
  isSafeHttpUrl,
  RETENTION_DEFAULT,
  RETENTION_KEEP_EVERYTHING,
  validateProxyEntry,
  validateSettingsDraft,
  type Settings,
  type SettingsDraft,
  type SettingsDraftErrors,
} from "./settingsHelpers.ts";

function ToggleSwitch({
  id,
  checked,
  onCheckedChange,
  disabled,
  ariaLabel,
}: {
  id: string;
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer",
        checked
          ? "border-[var(--accent)] bg-[var(--accent)]"
          : "border-[var(--muted-fg)]/50 bg-[var(--border)]",
      )}
    >
      <span
        className={cn(
          "pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform",
          checked ? "translate-x-5" : "translate-x-1",
        )}
      />
    </button>
  );
}

function ProxyListField({
  idPrefix,
  title,
  description,
  inputLabel,
  addLabel,
  listTestId,
  items,
  onChange,
  fieldError,
}: {
  idPrefix: string;
  title: string;
  description: string;
  inputLabel: string;
  addLabel: string;
  listTestId: string;
  items: string[];
  onChange: (next: string[]) => void;
  fieldError?: string;
}) {
  const [entryInput, setEntryInput] = useState("");
  const [entryError, setEntryError] = useState<string | null>(null);

  const handleAdd = () => {
    setEntryError(null);
    const res = validateProxyEntry(entryInput);
    if (res.error || !res.value) {
      setEntryError(res.error ?? "Invalid address or CIDR.");
      return;
    }
    if (items.includes(res.value)) {
      setEntryError(`${res.value} is already listed.`);
      return;
    }
    onChange([...items, res.value]);
    setEntryInput("");
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAdd();
    }
  };

  const shownError = entryError ?? fieldError;

  return (
    <div className="space-y-2.5 rounded-lg border border-[var(--border)] p-3.5">
      <div className="space-y-0.5">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="text-xs text-[var(--muted-fg)]">{description}</p>
      </div>

      <div data-testid={listTestId} className="flex flex-wrap gap-1.5">
        {items.length === 0 ? (
          <span className="text-xs text-[var(--muted-fg)]">No trusted proxies configured.</span>
        ) : (
          items.map((proxy) => (
            <Badge key={proxy} variant="neutral" className="gap-1.5 pr-1 font-mono text-xs">
              <span>{proxy}</span>
              <button
                type="button"
                aria-label={`Remove ${proxy}`}
                onClick={() => onChange(items.filter((item) => item !== proxy))}
                className="rounded-full p-0.5 text-[var(--muted-fg)] hover:bg-[var(--card)] hover:text-[var(--fg)] cursor-pointer"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </Badge>
          ))
        )}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <div className="flex-1 min-w-[200px] space-y-1">
          <Label htmlFor={`${idPrefix}-input`} className="text-xs text-[var(--muted-fg)]">
            {/* Short on screen (the card title names the listener); full name for screen readers. */}
            <span className="sr-only">{inputLabel}</span>
            <span aria-hidden="true">Address or CIDR</span>
          </Label>
          <Input
            id={`${idPrefix}-input`}
            value={entryInput}
            onChange={(e) => {
              setEntryInput(e.target.value);
              if (entryError) setEntryError(null);
            }}
            onKeyDown={handleKeyDown}
            placeholder="10.0.0.0/8 or 127.0.0.1"
            aria-invalid={shownError ? "true" : undefined}
          />
        </div>
        <Button type="button" variant="secondary" size="md" onClick={handleAdd}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{addLabel}</span>
        </Button>
      </div>

      {shownError && (
        <p role="alert" className="text-xs font-medium text-[var(--danger)]">
          {shownError}
        </p>
      )}
    </div>
  );
}

export function GeneralSettingsTab() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.v1.get("/admin/v1/settings"),
  });

  const updateQuery = useQuery({
    queryKey: ["update"],
    queryFn: () => api.v1.get("/admin/v1/update"),
  });

  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [baseline, setBaseline] = useState<Settings | null>(null);
  const [fieldErrors, setFieldErrors] = useState<SettingsDraftErrors>({});
  const [softBudgetInput, setSoftBudgetInput] = useState("");
  const [softBudgetInputError, setSoftBudgetInputError] = useState<string | null>(null);

  const [tzOpen, setTzOpen] = useState(false);
  const [tzSearch, setTzSearch] = useState("");
  const [tzActiveIdx, setTzActiveIdx] = useState(0);
  const tzContainerRef = useRef<HTMLDivElement | null>(null);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);

  const allTimeZones = useMemo(() => getSupportedTimeZones(), []);
  const filteredTimeZones = useMemo(
    () => filterTimeZones(allTimeZones, tzSearch).slice(0, 50),
    [allTimeZones, tzSearch],
  );

  const isDirty = useMemo(() => {
    if (!baseline || !draft) return false;
    const baseDraft = draftFromSettings(baseline);
    return JSON.stringify(baseDraft) !== JSON.stringify(draft);
  }, [baseline, draft]);

  useEffect(() => {
    if (!settingsQuery.data) return;
    if (!baseline || !isDirty) {
      setBaseline(settingsQuery.data);
      setDraft(draftFromSettings(settingsQuery.data));
    }
  }, [settingsQuery.data, baseline, isDirty]);

  const handleAddSoftBudget = () => {
    if (!draft) return;
    setSoftBudgetInputError(null);
    const res = addSoftBudgetPercent(draft.softBudgetDefaults, softBudgetInput);
    if (res.error || !res.next) {
      setSoftBudgetInputError(res.error ?? "Invalid percentage.");
      return;
    }
    setDraft({ ...draft, softBudgetDefaults: res.next });
    setSoftBudgetInput("");
    setFieldErrors((prev) => ({ ...prev, softBudgetDefaults: undefined }));
  };

  const handleSoftBudgetKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleAddSoftBudget();
    }
  };

  const selectTimeZone = (zone: string) => {
    if (!draft) return;
    setDraft({ ...draft, spendTimezone: zone });
    setTzSearch("");
    setTzOpen(false);
    setFieldErrors((prev) => ({ ...prev, spendTimezone: undefined }));
  };

  const handleTimeZoneKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setTzOpen(true);
      setTzActiveIdx((prev) =>
        filteredTimeZones.length > 0 ? Math.min(prev + 1, filteredTimeZones.length - 1) : 0,
      );
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setTzActiveIdx((prev) => Math.max(prev - 1, 0));
    } else if (e.key === "Escape") {
      setTzOpen(false);
    } else if (e.key === "Enter" && tzOpen && filteredTimeZones.length > 0) {
      e.preventDefault();
      const picked = filteredTimeZones[tzActiveIdx] ?? filteredTimeZones[0];
      if (picked) {
        selectTimeZone(picked);
      }
    }
  };

  const handleReset = () => {
    if (!baseline) return;
    setDraft(draftFromSettings(baseline));
    setFieldErrors({});
    setSoftBudgetInput("");
    setSoftBudgetInputError(null);
    setSaveError(null);
    setSaveSuccess(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft || !baseline) return;
    setSaveError(null);
    setSaveSuccess(null);

    const validated = validateSettingsDraft(draft);
    setFieldErrors(validated.errors);
    if (!validated.parsed) {
      return;
    }

    const diff = buildSettingsPatch(baseline, validated.parsed);
    if (diff.changedKeys.length === 0) {
      setDraft(draftFromSettings(baseline));
      setSaveSuccess("No changes to save.");
      return;
    }

    setSaving(true);
    try {
      const updated = await api.v1.patch("/admin/v1/settings", {
        body: diff.patch,
      });
      setBaseline(updated);
      setDraft(draftFromSettings(updated));
      setFieldErrors({});
      queryClient.setQueryData(["settings"], updated);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["settings"] }),
        queryClient.invalidateQueries({ queryKey: ["update"] }),
        queryClient.invalidateQueries({ queryKey: SYSTEM_STATUS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
        queryClient.invalidateQueries({ queryKey: ["exposure"] }),
      ]);
      const restartNote = diff.changedKeys.includes("spend_timezone")
        ? " Note: spend_timezone changes take effect when kman restarts."
        : "";
      setSaveSuccess(
        `Settings saved (${diff.changedKeys.join(", ")}).${restartNote}`,
      );
    } catch (err) {
      if (err instanceof ApiError) {
        setSaveError(err.message);
      } else {
        setSaveError("Could not save settings. Please try again.");
      }
    } finally {
      setSaving(false);
    }
  };

  if (settingsQuery.isLoading || !draft) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>General &amp; Runtime Settings</CardTitle>
          <CardDescription>Loading install and runtime configuration…</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (settingsQuery.isError) {
    return (
      <Alert variant="danger">
        {settingsQuery.error instanceof ApiError
          ? settingsQuery.error.message
          : "Could not load settings."}
      </Alert>
    );
  }

  const upd = updateQuery.data;
  const safeReleaseUrl = upd?.url && isSafeHttpUrl(upd.url) ? upd.url : null;

  return (
    <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-6">
      {saveError && <Alert variant="danger">{saveError}</Alert>}
      {saveSuccess && (
        <Alert variant="success" data-testid="settings-saved-alert">
          {saveSuccess}
        </Alert>
      )}

      {/* Privacy & Exposure */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <span>Privacy &amp; Client Addresses</span>
          </CardTitle>
          <CardDescription>
            Control whether client IP addresses appear in events, live feed, and key caller reports.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <Label htmlFor="setting-expose-clients" className="cursor-pointer">
                Expose client addresses
              </Label>
              <p className="text-xs text-[var(--muted-fg)]">
                Off by default so raw IP addresses stay out of APIs and the live feed. The change
                takes effect when you save settings, and is audited.
              </p>
            </div>
            <ToggleSwitch
              id="setting-expose-clients"
              checked={draft.exposeClientAddresses}
              onCheckedChange={(next) =>
                setDraft({ ...draft, exposeClientAddresses: next })
              }
            />
          </div>
        </CardContent>
      </Card>

      {/* Learning, Key Lifetimes & Spend Timezone */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
            <span>Detection, Key Lifetimes &amp; Spend Window</span>
          </CardTitle>
          <CardDescription>
            Configure location learning windows, default/maximum virtual key lifetimes, spend
            timezone, and default soft budget thresholds.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="setting-learning-period">Learning period</Label>
              <Input
                id="setting-learning-period"
                value={draft.learningPeriod}
                onChange={(e) => {
                  setDraft({ ...draft, learningPeriod: e.target.value });
                  setFieldErrors((prev) => ({ ...prev, learningPeriod: undefined }));
                }}
                placeholder="7d"
                aria-invalid={fieldErrors.learningPeriod ? "true" : undefined}
              />
              <p className="text-xs text-[var(--muted-fg)]">
                0s to 90d (applies immediately to existing keys).
              </p>
              {fieldErrors.learningPeriod && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {fieldErrors.learningPeriod}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="setting-default-key-ttl">Default key TTL</Label>
              <Input
                id="setting-default-key-ttl"
                value={draft.defaultKeyTtl}
                onChange={(e) => {
                  setDraft({ ...draft, defaultKeyTtl: e.target.value });
                  setFieldErrors((prev) => ({ ...prev, defaultKeyTtl: undefined }));
                }}
                placeholder="90d"
                aria-invalid={fieldErrors.defaultKeyTtl ? "true" : undefined}
              />
              <p className="text-xs text-[var(--muted-fg)]">
                1h to max key lifetime (default 90d).
              </p>
              {fieldErrors.defaultKeyTtl && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {fieldErrors.defaultKeyTtl}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="setting-max-key-lifetime">Max key lifetime</Label>
              <Input
                id="setting-max-key-lifetime"
                value={draft.maxKeyLifetime}
                onChange={(e) => {
                  setDraft({ ...draft, maxKeyLifetime: e.target.value });
                  setFieldErrors((prev) => ({
                    ...prev,
                    maxKeyLifetime: undefined,
                    defaultKeyTtl: undefined,
                  }));
                }}
                placeholder="365d"
                aria-invalid={fieldErrors.maxKeyLifetime ? "true" : undefined}
              />
              <p className="text-xs text-[var(--muted-fg)]">
                1h to 3650d (never-expiring ceiling disabled).
              </p>
              {fieldErrors.maxKeyLifetime && (
                <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                  {fieldErrors.maxKeyLifetime}
                </p>
              )}
            </div>
          </div>

          {/* Searchable IANA Spend Timezone */}
          <div className="space-y-1.5 max-w-md" ref={tzContainerRef}>
            <Label htmlFor="setting-spend-timezone">Spend timezone</Label>
            <div className="relative">
              <Input
                id="setting-spend-timezone"
                role="combobox"
                aria-expanded={tzOpen}
                aria-controls={tzOpen ? "spend-timezone-listbox" : undefined}
                aria-activedescendant={
                  tzOpen && filteredTimeZones[tzActiveIdx] !== undefined
                    ? `spend-timezone-option-${tzActiveIdx}`
                    : undefined
                }
                aria-autocomplete="list"
                autoComplete="off"
                value={draft.spendTimezone}
                onFocus={() => {
                  setTzSearch("");
                  setTzActiveIdx(0);
                  setTzOpen(true);
                }}
                onBlur={(e) => {
                  const nextFocus = e.relatedTarget as Node | null;
                  if (tzContainerRef.current?.contains(nextFocus)) return;
                  setTzOpen(false);
                }}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setDraft({ ...draft, spendTimezone: nextVal });
                  setTzSearch(nextVal);
                  setTzActiveIdx(0);
                  setTzOpen(true);
                  setFieldErrors((prev) => ({ ...prev, spendTimezone: undefined }));
                }}
                onKeyDown={handleTimeZoneKeyDown}
                placeholder="Search IANA timezone (e.g. UTC, Europe/Berlin)"
                aria-invalid={fieldErrors.spendTimezone ? "true" : undefined}
              />
              {tzOpen && (
                <ul
                  id="spend-timezone-listbox"
                  role="listbox"
                  aria-label="IANA timezones"
                  className="absolute z-40 mt-1 max-h-60 w-full overflow-y-auto rounded-md border border-[var(--border)] bg-[var(--card)] p-1 shadow-lg"
                >
                  {filteredTimeZones.length === 0 ? (
                    <li className="px-2.5 py-1.5 text-xs text-[var(--muted-fg)]">
                      No matching IANA timezone
                    </li>
                  ) : (
                    filteredTimeZones.map((zone, idx) => {
                      const selected = draft.spendTimezone === zone;
                      const active = idx === tzActiveIdx;
                      return (
                        <li
                          key={zone}
                          id={`spend-timezone-option-${idx}`}
                          role="option"
                          aria-selected={selected}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            selectTimeZone(zone);
                          }}
                          className={cn(
                            "flex cursor-pointer items-center justify-between rounded-sm px-2.5 py-1.5 text-sm",
                            active || selected
                              ? "bg-[var(--muted)] font-medium text-[var(--fg)]"
                              : "text-[var(--fg)] hover:bg-[var(--muted)]",
                          )}
                        >
                          <span>{zone}</span>
                          {selected && (
                            <span className="text-xs text-[var(--accent)]">Selected</span>
                          )}
                        </li>
                      );
                    })
                  )}
                </ul>
              )}
            </div>
            <p className="text-xs text-[var(--muted-fg)]">
              IANA timezone where daily/monthly spend resets at 00:00. Changes take effect on the
              next kman restart.
            </p>
            {fieldErrors.spendTimezone && (
              <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                {fieldErrors.spendTimezone}
              </p>
            )}
          </div>

          {/* Soft Budget Defaults */}
          <div className="space-y-2.5 rounded-lg border border-[var(--border)] p-3.5">
            <div className="space-y-0.5">
              <h3 className="text-sm font-medium">Soft budget defaults</h3>
              <p className="text-xs text-[var(--muted-fg)]">
                Rising spend-cap warning percentages (1–1000%, up to 10) for keys that do not set
                custom thresholds. An empty list disables default soft-budget warnings.
              </p>
            </div>

            <div data-testid="soft-budget-list" className="flex flex-wrap gap-1.5">
              {draft.softBudgetDefaults.length === 0 ? (
                <span className="text-xs text-[var(--muted-fg)]">
                  No default soft budget warnings (empty list).
                </span>
              ) : (
                draft.softBudgetDefaults.map((pct) => (
                  <Badge key={pct} variant="accent" className="gap-1.5 pr-1 text-xs">
                    <span>{pct}%</span>
                    <button
                      type="button"
                      aria-label={`Remove ${pct}% threshold`}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          softBudgetDefaults: draft.softBudgetDefaults.filter((v) => v !== pct),
                        })
                      }
                      className="rounded-full p-0.5 hover:bg-[var(--card)] cursor-pointer"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </Badge>
                ))
              )}
            </div>

            <div className="flex flex-wrap items-end gap-2">
              <div className="w-48 space-y-1">
                <Label htmlFor="setting-soft-budget-input" className="text-xs text-[var(--muted-fg)]">
                  Add soft budget threshold (%)
                </Label>
                <Input
                  id="setting-soft-budget-input"
                  value={softBudgetInput}
                  onChange={(e) => {
                    setSoftBudgetInput(e.target.value);
                    if (softBudgetInputError) setSoftBudgetInputError(null);
                  }}
                  onKeyDown={handleSoftBudgetKeyDown}
                  placeholder="75"
                  aria-invalid={
                    softBudgetInputError || fieldErrors.softBudgetDefaults ? "true" : undefined
                  }
                />
              </div>
              <Button type="button" variant="secondary" size="md" onClick={handleAddSoftBudget}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add threshold</span>
              </Button>
            </div>

            {(softBudgetInputError ?? fieldErrors.softBudgetDefaults) && (
              <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                {softBudgetInputError ?? fieldErrors.softBudgetDefaults}
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      {/* Runtime Settings: Retention, Update Check, Trusted Proxies */}
      <Card>
        <CardHeader>
          <CardTitle>Runtime Settings &amp; Reverse Proxies</CardTitle>
          <CardDescription>
            Runtime configuration persisted in SQLite — changes apply live without restarting kman.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {/* Retention */}
          <div className="space-y-1.5 max-w-md">
            <Label htmlFor="setting-retention">Data retention</Label>
            <Select
              value={draft.retention}
              onValueChange={(next) => {
                setDraft({ ...draft, retention: next });
                setFieldErrors((prev) => ({ ...prev, retention: undefined }));
              }}
            >
              <SelectTrigger id="setting-retention">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={RETENTION_DEFAULT}>
                  Default (30d events &amp; alerts, 400d hourly usage)
                </SelectItem>
                <SelectItem value={RETENTION_KEEP_EVERYTHING}>
                  Keep everything (never prune automatically)
                </SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-[var(--muted-fg)]">
              Controls automatic pruning of stored events, delivered alerts, and hourly usage.
            </p>
            {fieldErrors.retention && (
              <p role="alert" className="text-xs font-medium text-[var(--danger)]">
                {fieldErrors.retention}
              </p>
            )}
          </div>

          {/* Opt-in Update Check + Banner */}
          <div className="space-y-3 rounded-lg border border-[var(--border)] p-3.5">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <Label htmlFor="setting-update-check" className="cursor-pointer">
                  Check for new releases
                </Label>
                <p className="text-xs text-[var(--muted-fg)]">
                  Opt-in daily check against GitHub Releases. Sends only the kman version User-Agent
                  when enabled.
                </p>
              </div>
              <ToggleSwitch
                id="setting-update-check"
                checked={draft.updateCheck}
                onCheckedChange={(next) => setDraft({ ...draft, updateCheck: next })}
              />
            </div>

            <div data-testid="update-status-banner">
              {updateQuery.isLoading ? (
                <Alert variant="info" className="text-xs">
                  Checking release status…
                </Alert>
              ) : !upd || !upd.enabled ? (
                <Alert variant="info" className="flex items-start gap-2 text-xs">
                  <Info className="h-4 w-4 shrink-0 mt-0.5 text-[var(--muted-fg)]" aria-hidden="true" />
                  <span>
                    Update checks are disabled. Enable opt-in release checks above to notify you when
                    a newer version is released.
                  </span>
                </Alert>
              ) : upd.error ? (
                <Alert variant="warn" className="space-y-1 text-xs">
                  <p className="font-medium">Update check error: {upd.error}</p>
                  {upd.latest && (
                    <p className="text-[var(--muted-fg)]">
                      Last known release: {upd.latest}
                      {upd.current ? ` (running ${upd.current})` : ""}
                    </p>
                  )}
                </Alert>
              ) : upd.available && upd.latest ? (
                <Alert variant="warn" className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-start gap-2">
                    <ArrowUpCircle className="h-4 w-4 shrink-0 mt-0.5 text-[var(--warn)]" aria-hidden="true" />
                    <div>
                      <p className="font-medium">
                        Newer release available: {upd.latest}
                        {upd.current ? ` (running ${upd.current})` : ""}
                      </p>
                      {upd.checked_at && (
                        <p className="text-[var(--muted-fg)]">
                          Checked {formatTimestamp(upd.checked_at)}
                        </p>
                      )}
                    </div>
                  </div>
                  {safeReleaseUrl && (
                    <a
                      href={safeReleaseUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
                    >
                      <span>View release {upd.latest}</span>
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    </a>
                  )}
                </Alert>
              ) : (
                <Alert variant="success" className="flex items-start gap-2 text-xs">
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <div>
                    <p className="font-medium">
                      {upd.latest
                        ? `Up to date (${upd.current || upd.latest})`
                        : "Update checks enabled"}
                    </p>
                    {upd.checked_at && (
                      <p className="text-[var(--muted-fg)]">
                        Last checked {formatTimestamp(upd.checked_at)}
                      </p>
                    )}
                  </div>
                </Alert>
              )}
            </div>
          </div>

          {/* Trusted Proxies & Dashboard Trusted Proxies */}
          <div className="grid gap-4 lg:grid-cols-2">
            <ProxyListField
              idPrefix="setting-trusted-proxies"
              title="Proxy listener: trusted proxies"
              description="Reverse proxy IPs or CIDRs in front of the AI proxy listener whose X-Forwarded-For headers kman trusts."
              inputLabel="Add proxy listener trusted address or CIDR"
              addLabel="Add to proxy listener"
              listTestId="trusted-proxies-list"
              items={draft.trustedProxies}
              onChange={(next) => {
                setDraft({ ...draft, trustedProxies: next });
                setFieldErrors((prev) => ({ ...prev, trustedProxies: undefined }));
              }}
              fieldError={fieldErrors.trustedProxies}
            />

            <ProxyListField
              idPrefix="setting-dashboard-trusted-proxies"
              title="Dashboard: trusted proxies"
              description="Reverse proxy IPs or CIDRs in front of the dashboard listener whose X-Forwarded-For headers kman trusts."
              inputLabel="Add dashboard trusted address or CIDR"
              addLabel="Add to dashboard"
              listTestId="dashboard-trusted-proxies-list"
              items={draft.dashboardTrustedProxies}
              onChange={(next) => {
                setDraft({ ...draft, dashboardTrustedProxies: next });
                setFieldErrors((prev) => ({ ...prev, dashboardTrustedProxies: undefined }));
              }}
              fieldError={fieldErrors.dashboardTrustedProxies}
            />
          </div>
        </CardContent>
      </Card>

      <div
        data-testid="settings-save-bar"
        className="sticky bottom-0 z-30 -mx-4 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border)] bg-[var(--card)]/95 px-4 py-3 backdrop-blur-xs sm:-mx-6 sm:px-6"
      >
        <span
          className={cn(
            "mr-auto text-xs font-medium",
            isDirty ? "text-[var(--warn)]" : "text-[var(--muted-fg)]",
          )}
          role="status"
        >
          {isDirty ? "Unsaved changes" : "All changes saved"}
        </span>
        {isDirty && (
          <Button type="button" variant="outline" onClick={handleReset} disabled={saving}>
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            <span>Reset changes</span>
          </Button>
        )}
        <Button type="submit" disabled={saving || !isDirty}>
          <Save className="h-4 w-4" aria-hidden="true" />
          <span>{saving ? "Saving…" : "Save settings"}</span>
        </Button>
      </div>
    </form>
  );
}
