import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Coins,
  FileUp,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { useMemo, useState, type ChangeEvent, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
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
import {
  buildPriceOverridePayload,
  formatMicroInt,
  formatMicroRateUSD,
  microToRateInput,
  parsePriceAmount,
  parsePriceOverrideImport,
  type PriceInputUnit,
  type PriceModel,
  type PriceOverride,
  type PriceOverrideDraft,
  type PriceOverrideFormErrors,
  type SystemStatusResponse,
} from "../lib/priceImport.ts";

const INSTALL_SCOPE_SENTINEL = "__install__";
const BUILTIN_PAGE_SIZE = 50;

const JSON_IMPORT_SAMPLE = JSON.stringify(
  [
    {
      model: "custom-model-v1",
      input_micro: 1_000_000,
      output_micro: 3_000_000,
      max_output: 8192,
    },
  ],
  null,
  2,
);

const CSV_IMPORT_SAMPLE = [
  "upstream,model,input_usd,output_usd,max_output,cached_usd",
  ",custom-model-v1,1.00,3.00,8192,0.25",
].join("\n");

function emptyDraft(overrides: Partial<PriceOverrideDraft> = {}): PriceOverrideDraft {
  return {
    upstream: "",
    model: "",
    unit: "usd",
    input: "",
    output: "",
    maxOutput: "",
    cached: "",
    cacheWrite: "",
    cacheWrite1h: "",
    audioInput: "",
    audioOutput: "",
    audioCached: "",
    ...overrides,
  };
}

function draftFromOverride(o: PriceOverride): PriceOverrideDraft {
  return {
    upstream: o.upstream ?? "",
    model: o.model,
    unit: "usd",
    input: microToRateInput(o.input_micro, "usd"),
    output: microToRateInput(o.output_micro, "usd"),
    maxOutput: String(o.max_output),
    cached: microToRateInput(o.cached_micro, "usd"),
    cacheWrite: microToRateInput(o.cache_write_micro, "usd"),
    cacheWrite1h: microToRateInput(o.cache_write_1h_micro, "usd"),
    audioInput: microToRateInput(o.audio_input_micro, "usd"),
    audioOutput: microToRateInput(o.audio_output_micro, "usd"),
    audioCached: microToRateInput(o.audio_cached_micro, "usd"),
  };
}

function hasAnyOptionalRate(o: PriceOverride): boolean {
  return (
    o.cached_micro !== undefined ||
    o.cache_write_micro !== undefined ||
    o.cache_write_1h_micro !== undefined ||
    o.audio_input_micro !== undefined ||
    o.audio_output_micro !== undefined ||
    o.audio_cached_micro !== undefined
  );
}

function formatDateTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString();
}

function formatDateOnly(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toISOString().slice(0, 10);
}

function RateCell({ micro }: { micro: number }) {
  return (
    <div className="tabular-nums">
      <div className="font-medium text-[var(--fg)]">{formatMicroRateUSD(micro)}</div>
      <div className="text-[11px] text-[var(--muted-fg)]">{formatMicroInt(micro)}</div>
    </div>
  );
}

function ConversionHint({ raw, unit }: { raw: string; unit: PriceInputUnit }) {
  const parsed = parsePriceAmount(raw, unit, { required: false });
  if (parsed.micro === undefined) return null;
  return (
    <p className="text-xs text-[var(--muted-fg)] tabular-nums">
      {unit === "usd"
        ? `= ${formatMicroInt(parsed.micro)} / 1M tokens`
        : `= ${formatMicroRateUSD(parsed.micro)} / 1M tokens`}
    </p>
  );
}

export function PricingPage() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [builtinSearch, setBuiltinSearch] = useState("");
  const [sectionFilter, setSectionFilter] = useState("all");
  const [builtinPage, setBuiltinPage] = useState(0);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Set / Edit Override modal state
  const [overrideDialogOpen, setOverrideDialogOpen] = useState(false);
  const [overrideMode, setOverrideMode] = useState<"add" | "edit">("add");
  const [draft, setDraft] = useState<PriceOverrideDraft>(() => emptyDraft());
  const [showOptionalRates, setShowOptionalRates] = useState(false);
  const [formErrors, setFormErrors] = useState<PriceOverrideFormErrors>({});
  const [overrideServerError, setOverrideServerError] = useState<string | null>(null);
  const [savingOverride, setSavingOverride] = useState(false);

  // Remove Override modal state
  const [removeTarget, setRemoveTarget] = useState<PriceOverride | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  // Bulk Import modal state
  const [importOpen, setImportOpen] = useState(false);
  const [importFormat, setImportFormat] = useState<"auto" | "json" | "csv">("auto");
  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);
  const [importServerError, setImportServerError] = useState<string | null>(null);

  const pricesQuery = useQuery({
    queryKey: ["prices"],
    queryFn: () => api.v1.get("/admin/v1/prices", { query: {} }),
  });

  const priceStatusQuery = useQuery({
    queryKey: ["prices-status"],
    queryFn: () => api.v1.get("/admin/v1/prices/status"),
  });

  const systemStatusQuery = useQuery({
    queryKey: ["system-status"],
    queryFn: () => api.fetchJson<SystemStatusResponse>("/ui/api/system/status"),
  });

  const upstreamsQuery = useQuery({
    queryKey: ["upstreams"],
    queryFn: () => api.v1.get("/admin/v1/upstreams"),
  });

  const invalidatePricing = () => {
    void queryClient.invalidateQueries({ queryKey: ["prices"] });
    void queryClient.invalidateQueries({ queryKey: ["prices-status"] });
    void queryClient.invalidateQueries({ queryKey: ["system-status"] });
    void queryClient.invalidateQueries({ queryKey: ["events"] });
  };

  const priceStatus = priceStatusQuery.data ?? pricesQuery.data?.status;
  const overrides = pricesQuery.data?.overrides ?? [];
  const models = pricesQuery.data?.models ?? [];
  const upstreams = upstreamsQuery.data?.upstreams ?? [];
  const unpricedModels = systemStatusQuery.data?.unpriced_models ?? [];

  const upstreamNames = useMemo(() => {
    const names = new Set<string>(upstreams.map((u) => u.name));
    if (draft.upstream.trim()) {
      names.add(draft.upstream.trim());
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [upstreams, draft.upstream]);

  const overriddenSectionsByModel = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const o of overrides) {
      let set = map.get(o.model);
      if (!set) {
        set = new Set<string>();
        map.set(o.model, set);
      }
      for (const h of o.hides ?? []) {
        set.add(h);
      }
    }
    return map;
  }, [overrides]);

  const availableSections = useMemo(() => {
    const set = new Set<string>(["global"]);
    for (const m of models) {
      set.add(m.preset || "global");
    }
    return Array.from(set).sort((a, b) => {
      if (a === "global") return -1;
      if (b === "global") return 1;
      return a.localeCompare(b);
    });
  }, [models]);

  const filteredModels = useMemo(() => {
    const q = builtinSearch.trim().toLowerCase();
    return models.filter((m) => {
      const section = m.preset || "global";
      if (sectionFilter !== "all" && section !== sectionFilter) {
        return false;
      }
      if (q && !m.model.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [models, builtinSearch, sectionFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredModels.length / BUILTIN_PAGE_SIZE));
  const clampedPage = Math.min(builtinPage, totalPages - 1);
  const pageModels = useMemo(
    () =>
      filteredModels.slice(
        clampedPage * BUILTIN_PAGE_SIZE,
        (clampedPage + 1) * BUILTIN_PAGE_SIZE,
      ),
    [filteredModels, clampedPage],
  );

  const importPreview = useMemo(() => {
    if (!importText.trim()) return null;
    return parsePriceOverrideImport(importText, importFormat);
  }, [importText, importFormat]);

  const openAddDialog = (prefill: Partial<PriceOverrideDraft> = {}, expandOptional = false) => {
    setOverrideMode("add");
    setDraft(emptyDraft(prefill));
    setShowOptionalRates(expandOptional);
    setFormErrors({});
    setOverrideServerError(null);
    setOverrideDialogOpen(true);
  };

  const openEditDialog = (override: PriceOverride) => {
    setOverrideMode("edit");
    setDraft(draftFromOverride(override));
    setShowOptionalRates(hasAnyOptionalRate(override));
    setFormErrors({});
    setOverrideServerError(null);
    setOverrideDialogOpen(true);
  };

  const openFromBuiltin = (m: PriceModel) => {
    openAddDialog(
      {
        upstream: "",
        model: m.model,
        unit: "usd",
        input: microToRateInput(m.input_micro, "usd"),
        output: microToRateInput(m.output_micro, "usd"),
        maxOutput: String(m.max_output),
        cached: microToRateInput(m.cached_micro, "usd"),
        cacheWrite: microToRateInput(m.cache_write_micro, "usd"),
        audioInput: microToRateInput(m.audio_input_micro, "usd"),
        audioOutput: microToRateInput(m.audio_output_micro, "usd"),
      },
      m.cached_micro !== undefined ||
        m.cache_write_micro !== undefined ||
        m.audio_input_micro !== undefined ||
        m.audio_output_micro !== undefined,
    );
  };

  const handleUnitChange = (nextUnit: PriceInputUnit) => {
    if (nextUnit === draft.unit) return;
    const convertField = (raw: string) => {
      const parsed = parsePriceAmount(raw, draft.unit, { required: false });
      if (parsed.micro === undefined) return raw;
      return microToRateInput(parsed.micro, nextUnit);
    };
    setDraft((prev) => ({
      ...prev,
      unit: nextUnit,
      input: convertField(prev.input),
      output: convertField(prev.output),
      cached: convertField(prev.cached),
      cacheWrite: convertField(prev.cacheWrite),
      cacheWrite1h: convertField(prev.cacheWrite1h),
      audioInput: convertField(prev.audioInput),
      audioOutput: convertField(prev.audioOutput),
      audioCached: convertField(prev.audioCached),
    }));
    setFormErrors({});
  };

  const handleSaveOverride = async (e: FormEvent) => {
    e.preventDefault();
    setOverrideServerError(null);
    const { payload, errors } = buildPriceOverridePayload(draft);
    setFormErrors(errors);
    if (!payload) return;

    setSavingOverride(true);
    try {
      const saved = await api.v1.put("/admin/v1/price-overrides", { body: payload });
      setOverrideDialogOpen(false);
      setFeedback(
        `Saved ${saved.upstream ? `upstream "${saved.upstream}"` : "install-wide"} price override for ${saved.model}.`,
      );
      invalidatePricing();
    } catch (err) {
      setOverrideServerError(
        err instanceof ApiError ? err.message : "Failed to save price override.",
      );
    } finally {
      setSavingOverride(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      await api.v1.del("/admin/v1/price-overrides", {
        query: {
          model: removeTarget.model,
          ...(removeTarget.upstream_id || removeTarget.upstream
            ? { upstream: removeTarget.upstream_id || removeTarget.upstream }
            : {}),
        },
      });
      const scopeLabel = removeTarget.upstream
        ? `upstream "${removeTarget.upstream}"`
        : "install-wide";
      setFeedback(`Removed ${scopeLabel} override for ${removeTarget.model}.`);
      setRemoveTarget(null);
      invalidatePricing();
    } catch (err) {
      setRemoveError(err instanceof ApiError ? err.message : "Failed to remove override.");
    } finally {
      setRemoving(false);
    }
  };

  const handleFileUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const content = await file.text();
    setImportText(content);
    setImportServerError(null);
    if (file.name.toLowerCase().endsWith(".json")) {
      setImportFormat("json");
    } else if (file.name.toLowerCase().endsWith(".csv")) {
      setImportFormat("csv");
    } else {
      setImportFormat("auto");
    }
  };

  const handleConfirmImport = async () => {
    if (!importPreview || importPreview.errors.length > 0 || importPreview.overrides.length === 0) {
      return;
    }
    setImporting(true);
    setImportServerError(null);
    try {
      const result = await api.v1.post("/admin/v1/price-overrides/import", {
        body: { overrides: importPreview.overrides },
      });
      setImportOpen(false);
      setImportText("");
      setFeedback(
        `Imported ${result.overrides.length} price overrides (${result.changed} changed, ${result.unchanged} unchanged).`,
      );
      invalidatePricing();
    } catch (err) {
      setImportServerError(
        err instanceof ApiError
          ? `${err.message} (All changes rolled back; nothing was imported.)`
          : "Atomic import failed; no overrides were changed.",
      );
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Pricing &amp; Overrides</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Inspect built-in model prices, unblock refused models, and manage install-wide or
            per-upstream price overrides.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            onClick={() => {
              setImportServerError(null);
              setImportOpen(true);
            }}
            data-testid="open-bulk-import"
          >
            <FileUp className="h-4 w-4" aria-hidden="true" />
            Bulk import
          </Button>
          <Button onClick={() => openAddDialog()} data-testid="open-set-override">
            <Plus className="h-4 w-4" aria-hidden="true" />
            Set price override
          </Button>
        </div>
      </div>

      {feedback && (
        <Alert variant="success" data-testid="pricing-feedback" className="flex items-center justify-between gap-3">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{feedback}</span>
          </span>
          <Button variant="ghost" size="sm" onClick={() => setFeedback(null)}>
            Dismiss
          </Button>
        </Alert>
      )}

      {priceStatus && (
        <Card data-testid="price-data-status">
          <CardContent className="flex flex-col gap-2 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Coins className="h-4 w-4 text-[var(--muted-fg)]" aria-hidden="true" />
              <span className="font-medium">Built-in price table</span>
              <span className="text-[var(--muted-fg)]">
                Generated {formatDateOnly(priceStatus.generated_at)} ({priceStatus.age_days}{" "}
                {priceStatus.age_days === 1 ? "day" : "days"} old)
              </span>
            </div>
            {priceStatus.stale ? (
              <Badge variant="warn">Stale (&gt;60 days)</Badge>
            ) : (
              <Badge variant="success">Up to date</Badge>
            )}
          </CardContent>
        </Card>
      )}

      {priceStatus?.stale && (
        <Alert variant="warn" data-testid="price-staleness-warning" className="flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="font-medium">Built-in pricing data is stale</p>
            <p className="text-xs text-[var(--muted-fg)]">
              {priceStatus.notice ||
                `Built-in price data is ${priceStatus.age_days} days old. Upgrade kman to refresh built-in rates, or set custom price overrides below.`}
            </p>
          </div>
        </Alert>
      )}

      {unpricedModels.length > 0 && (
        <Alert variant="warn" data-testid="unpriced-models-banner" className="space-y-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5" aria-hidden="true" />
            <div>
              <p className="font-semibold">
                {unpricedModels.length}{" "}
                {unpricedModels.length === 1 ? "unpriced model" : "unpriced models"} refused by proxy
              </p>
              <p className="text-xs text-[var(--muted-fg)]">
                Virtual keys with a spend cap or allowed-models policy cannot use models without a
                price. Set a price override to unblock future requests immediately.
              </p>
            </div>
          </div>

          <div className="space-y-2">
            {unpricedModels.map((item) => (
              <div
                key={`${item.upstream}::${item.model}`}
                data-testid={`unpriced-item-${item.model || "unknown"}`}
                className="flex flex-col gap-2 rounded-lg border border-[var(--warn)]/30 bg-[var(--card)] p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold">
                      {item.model || "Unkept model name"}
                    </span>
                    <Badge variant="neutral">Upstream: {item.upstream}</Badge>
                    {item.preset && <Badge variant="neutral">Preset: {item.preset}</Badge>}
                    <Badge variant="danger">
                      {item.refused} {item.refused === 1 ? "refusal" : "refusals"}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--muted-fg)]">
                    <span>Last seen {formatDateTime(item.last_seen)}</span>
                    {item.keys.length > 0 && (
                      <>
                        <span>•</span>
                        <span>Keys:</span>
                        {item.keys.map((k, idx) => (
                          <span key={k.id}>
                            {idx > 0 && ", "}
                            <Link
                              to={`/keys/${k.id}`}
                              className="font-medium text-[var(--accent)] hover:underline"
                            >
                              {k.name || k.id}
                            </Link>
                          </span>
                        ))}
                      </>
                    )}
                  </div>
                </div>

                {item.model ? (
                  <Button
                    size="sm"
                    data-testid={`unpriced-set-price-${item.model}`}
                    onClick={() =>
                      openAddDialog({
                        upstream: item.upstream,
                        model: item.model,
                      })
                    }
                  >
                    Set Price
                  </Button>
                ) : (
                  <Link
                    to="/feed"
                    className="text-xs font-medium text-[var(--accent)] hover:underline"
                  >
                    Inspect in Live Feed
                  </Link>
                )}
              </div>
            ))}
          </div>
        </Alert>
      )}

      <Card>
        <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Custom Price Overrides ({overrides.length})</CardTitle>
            <CardDescription>
              Overrides take precedence over built-in pricing until removed. Per-upstream overrides
              also bypass that upstream&apos;s regional price multiplier.
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent>
          {pricesQuery.isError ? (
            <Alert variant="danger">Could not load price overrides.</Alert>
          ) : pricesQuery.isLoading ? (
            <p className="py-6 text-center text-sm text-[var(--muted-fg)]">
              Loading price overrides…
            </p>
          ) : overrides.length === 0 ? (
            <div className="py-8 text-center space-y-2" data-testid="overrides-empty-state">
              <p className="text-sm font-medium">No custom price overrides</p>
              <p className="text-xs text-[var(--muted-fg)]">
                All metered requests currently use built-in price table rates.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
              <table className="w-full text-left text-sm" data-testid="overrides-table">
                <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase text-[var(--muted-fg)]">
                  <tr>
                    <th className="px-3 py-2.5">Scope</th>
                    <th className="px-3 py-2.5">Model</th>
                    <th className="px-3 py-2.5">Input / 1M</th>
                    <th className="px-3 py-2.5">Output / 1M</th>
                    <th className="px-3 py-2.5">Max output</th>
                    <th className="px-3 py-2.5">Optional rates</th>
                    <th className="px-3 py-2.5">Hides</th>
                    <th className="px-3 py-2.5">Updated</th>
                    <th className="px-3 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {overrides.map((o) => {
                    const scopeSlug = o.upstream || "install";
                    const optParts: string[] = [];
                    if (o.cached_micro !== undefined) {
                      optParts.push(`Cached ${formatMicroRateUSD(o.cached_micro)}`);
                    }
                    if (o.cache_write_micro !== undefined) {
                      optParts.push(`Write ${formatMicroRateUSD(o.cache_write_micro)}`);
                    }
                    if (o.cache_write_1h_micro !== undefined) {
                      optParts.push(`Write 1h ${formatMicroRateUSD(o.cache_write_1h_micro)}`);
                    }
                    if (o.audio_input_micro !== undefined) {
                      optParts.push(`Audio in ${formatMicroRateUSD(o.audio_input_micro)}`);
                    }
                    if (o.audio_output_micro !== undefined) {
                      optParts.push(`Audio out ${formatMicroRateUSD(o.audio_output_micro)}`);
                    }
                    if (o.audio_cached_micro !== undefined) {
                      optParts.push(`Audio cached ${formatMicroRateUSD(o.audio_cached_micro)}`);
                    }

                    return (
                      <tr
                        key={`${o.upstream_id || "install"}::${o.model}`}
                        data-testid={`override-row-${scopeSlug}-${o.model}`}
                        className="hover:bg-[var(--muted)]/30"
                      >
                        <td className="px-3 py-3 align-top">
                          {o.upstream ? (
                            <Badge variant="neutral">Upstream: {o.upstream}</Badge>
                          ) : (
                            <Badge variant="accent">Install-wide</Badge>
                          )}
                        </td>
                        <td className="px-3 py-3 align-top font-mono font-medium">{o.model}</td>
                        <td className="px-3 py-3 align-top">
                          <RateCell micro={o.input_micro} />
                        </td>
                        <td className="px-3 py-3 align-top">
                          <RateCell micro={o.output_micro} />
                        </td>
                        <td className="px-3 py-3 align-top tabular-nums">
                          {o.max_output.toLocaleString("en-US")}
                        </td>
                        <td className="px-3 py-3 align-top text-xs text-[var(--muted-fg)]">
                          {optParts.length > 0 ? optParts.join(" • ") : "Fallback defaults"}
                        </td>
                        <td className="px-3 py-3 align-top">
                          {(o.hides?.length ?? 0) > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {o.hides!.map((h) => (
                                <Badge key={h} variant="warn">
                                  {h}
                                </Badge>
                              ))}
                            </div>
                          ) : (
                            <span className="text-xs text-[var(--muted-fg)]">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3 align-top text-xs text-[var(--muted-fg)]">
                          <div>{o.actor}</div>
                          <div>{formatDateTime(o.updated_at)}</div>
                        </td>
                        <td className="px-3 py-3 align-top text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              data-testid={`edit-override-${scopeSlug}-${o.model}`}
                              onClick={() => openEditDialog(o)}
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              data-testid={`remove-override-${scopeSlug}-${o.model}`}
                              onClick={() => {
                                setRemoveError(null);
                                setRemoveTarget(o);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              Remove
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="space-y-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle>Built-in Price Table ({filteredModels.length})</CardTitle>
              <CardDescription>
                Rates in USD and microdollars (µ$) per 1 million tokens.
              </CardDescription>
            </div>
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--muted-fg)]"
                aria-hidden="true"
              />
              <Input
                aria-label="Search built-in models"
                data-testid="builtin-search-input"
                className="pl-9"
                placeholder="Search built-in models by ID (e.g. gpt-4o-mini, claude)…"
                value={builtinSearch}
                onChange={(e) => {
                  setBuiltinSearch(e.target.value);
                  setBuiltinPage(0);
                }}
              />
            </div>

            <div className="w-48">
              <Select
                value={sectionFilter}
                onValueChange={(val) => {
                  setSectionFilter(val);
                  setBuiltinPage(0);
                }}
              >
                <SelectTrigger aria-label="Filter by section" data-testid="builtin-section-filter">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All sections</SelectItem>
                  {availableSections.map((sec) => (
                    <SelectItem key={sec} value={sec}>
                      {sec}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-3">
          {pricesQuery.isError ? (
            <Alert variant="danger">Could not load built-in price table.</Alert>
          ) : pricesQuery.isLoading ? (
            <p className="py-6 text-center text-sm text-[var(--muted-fg)]">
              Loading built-in model prices…
            </p>
          ) : filteredModels.length === 0 ? (
            <div className="py-8 text-center space-y-2" data-testid="builtin-no-matches">
              <p className="text-sm text-[var(--muted-fg)]">
                No built-in models match your search or section filter.
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setBuiltinSearch("");
                  setSectionFilter("all");
                  setBuiltinPage(0);
                }}
              >
                Clear filters
              </Button>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                <table className="w-full text-left text-sm" data-testid="builtin-prices-table">
                  <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase text-[var(--muted-fg)]">
                    <tr>
                      <th className="px-3 py-2.5">Model</th>
                      <th className="px-3 py-2.5">Section</th>
                      <th className="px-3 py-2.5">Mode</th>
                      <th className="px-3 py-2.5">Input / 1M</th>
                      <th className="px-3 py-2.5">Output / 1M</th>
                      <th className="px-3 py-2.5">Cached / 1M</th>
                      <th className="px-3 py-2.5">Max output</th>
                      <th className="px-3 py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {pageModels.map((m) => {
                      const section = m.preset || "global";
                      const isOverridden = Boolean(
                        overriddenSectionsByModel.get(m.model)?.has(section),
                      );
                      return (
                        <tr
                          key={`${section}::${m.model}`}
                          className="hover:bg-[var(--muted)]/30"
                        >
                          <td className="px-3 py-2.5 align-top">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-medium">{m.model}</span>
                              {m.reviewed && <Badge variant="success">Reviewed</Badge>}
                              {isOverridden && <Badge variant="warn">Overridden</Badge>}
                            </div>
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            <Badge variant={m.preset ? "neutral" : "accent"}>{section}</Badge>
                          </td>
                          <td className="px-3 py-2.5 align-top text-xs text-[var(--muted-fg)]">
                            {m.mode}
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            <RateCell micro={m.input_micro} />
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            <RateCell micro={m.output_micro} />
                          </td>
                          <td className="px-3 py-2.5 align-top">
                            {m.cached_micro !== undefined ? (
                              <RateCell micro={m.cached_micro} />
                            ) : (
                              <span className="text-xs text-[var(--muted-fg)]">—</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 align-top tabular-nums text-xs">
                            <div>{m.max_output.toLocaleString("en-US")}</div>
                            {m.context_window ? (
                              <div className="text-[var(--muted-fg)]">
                                ctx {m.context_window.toLocaleString("en-US")}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-3 py-2.5 align-top text-right">
                            <Button
                              size="sm"
                              variant="outline"
                              data-testid={`override-builtin-${section}-${m.model}`}
                              onClick={() => openFromBuiltin(m)}
                            >
                              Override
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {totalPages > 1 && (
                <div className="flex items-center justify-between text-xs text-[var(--muted-fg)]">
                  <span>
                    Showing {clampedPage * BUILTIN_PAGE_SIZE + 1}–
                    {Math.min((clampedPage + 1) * BUILTIN_PAGE_SIZE, filteredModels.length)} of{" "}
                    {filteredModels.length} models
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={clampedPage === 0}
                      onClick={() => setBuiltinPage((p) => Math.max(0, p - 1))}
                    >
                      Previous
                    </Button>
                    <span>
                      Page {clampedPage + 1} of {totalPages}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={clampedPage >= totalPages - 1}
                      onClick={() => setBuiltinPage((p) => Math.min(totalPages - 1, p + 1))}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {/* Set / Edit Price Override Modal */}
      <Dialog open={overrideDialogOpen} onOpenChange={setOverrideDialogOpen}>
        <DialogContent data-testid="price-override-dialog">
          <DialogHeader>
            <DialogTitle>
              {overrideMode === "edit" ? "Edit price override" : "Set price override"}
            </DialogTitle>
            <DialogDescription>
              Configure rates per 1 million tokens and max output reservation size. Zero ($0) is
              allowed for free/local models.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={(e) => void handleSaveOverride(e)} className="mt-4 space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="override-scope">Scope</Label>
                <Select
                  value={draft.upstream || INSTALL_SCOPE_SENTINEL}
                  onValueChange={(val) =>
                    setDraft((prev) => ({
                      ...prev,
                      upstream: val === INSTALL_SCOPE_SENTINEL ? "" : val,
                    }))
                  }
                  disabled={overrideMode === "edit"}
                >
                  <SelectTrigger id="override-scope" data-testid="override-scope-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={INSTALL_SCOPE_SENTINEL}>
                      Install-wide (all upstreams)
                    </SelectItem>
                    {upstreamNames.map((name) => (
                      <SelectItem key={name} value={name}>
                        Upstream: {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="override-model">Model ID</Label>
                <Input
                  id="override-model"
                  data-testid="override-model-input"
                  placeholder="e.g. gpt-4o-mini or custom-model"
                  value={draft.model}
                  disabled={overrideMode === "edit"}
                  onChange={(e) => setDraft((prev) => ({ ...prev, model: e.target.value }))}
                />
                {formErrors.model && (
                  <p className="text-xs text-[var(--danger)]">{formErrors.model}</p>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--muted)]/40 px-3 py-2">
              <span className="text-xs font-medium text-[var(--muted-fg)]">Price input unit</span>
              <div className="inline-flex items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant={draft.unit === "usd" ? "primary" : "ghost"}
                  data-testid="override-unit-usd"
                  onClick={() => handleUnitChange("usd")}
                >
                  USD / 1M
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={draft.unit === "micro" ? "primary" : "ghost"}
                  data-testid="override-unit-micro"
                  onClick={() => handleUnitChange("micro")}
                >
                  Microdollars (µ$)
                </Button>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="override-input">
                  Input ({draft.unit === "usd" ? "USD / 1M" : "µ$ / 1M"})
                </Label>
                <Input
                  id="override-input"
                  data-testid="override-input-price"
                  placeholder={draft.unit === "usd" ? "1.50" : "1500000"}
                  value={draft.input}
                  onChange={(e) => setDraft((prev) => ({ ...prev, input: e.target.value }))}
                />
                <ConversionHint raw={draft.input} unit={draft.unit} />
                {formErrors.input && (
                  <p className="text-xs text-[var(--danger)]">{formErrors.input}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="override-output">
                  Output ({draft.unit === "usd" ? "USD / 1M" : "µ$ / 1M"})
                </Label>
                <Input
                  id="override-output"
                  data-testid="override-output-price"
                  placeholder={draft.unit === "usd" ? "6.00" : "6000000"}
                  value={draft.output}
                  onChange={(e) => setDraft((prev) => ({ ...prev, output: e.target.value }))}
                />
                <ConversionHint raw={draft.output} unit={draft.unit} />
                {formErrors.output && (
                  <p className="text-xs text-[var(--danger)]">{formErrors.output}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="override-max-output">Max output tokens</Label>
                <Input
                  id="override-max-output"
                  data-testid="override-max-output"
                  placeholder="4096"
                  value={draft.maxOutput}
                  onChange={(e) => setDraft((prev) => ({ ...prev, maxOutput: e.target.value }))}
                />
                {formErrors.maxOutput && (
                  <p className="text-xs text-[var(--danger)]">{formErrors.maxOutput}</p>
                )}
              </div>
            </div>

            <div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="toggle-optional-rates"
                onClick={() => setShowOptionalRates((v) => !v)}
              >
                {showOptionalRates
                  ? "Hide optional cache & audio rates"
                  : "Show optional cache & audio rates"}
              </Button>

              {showOptionalRates && (
                <div className="mt-3 space-y-3 rounded-lg border border-[var(--border)] p-3">
                  <p className="text-xs text-[var(--muted-fg)]">
                    Leave optional rates blank to inherit standard input/output fallback rates. Enter{" "}
                    <code>0</code> to explicitly price at $0.00.
                  </p>
                  <div className="grid gap-3 sm:grid-cols-3">
                    {(
                      [
                        { key: "cached", id: "override-cached", label: "Cached input" },
                        { key: "cacheWrite", id: "override-cache-write", label: "Cache write" },
                        { key: "cacheWrite1h", id: "override-cache-write-1h", label: "1h cache write" },
                        { key: "audioInput", id: "override-audio-in", label: "Audio input" },
                        { key: "audioOutput", id: "override-audio-out", label: "Audio output" },
                        { key: "audioCached", id: "override-audio-cached", label: "Audio cached" },
                      ] as const
                    ).map((field) => (
                      <div key={field.key} className="space-y-1">
                        <Label htmlFor={field.id}>{field.label}</Label>
                        <Input
                          id={field.id}
                          value={draft[field.key]}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                          }
                        />
                        {formErrors[field.key] && (
                          <p className="text-xs text-[var(--danger)]">{formErrors[field.key]}</p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {overrideServerError && (
              <Alert variant="danger" data-testid="override-server-error">
                {overrideServerError}
              </Alert>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setOverrideDialogOpen(false)}
                disabled={savingOverride}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={savingOverride}
                data-testid="override-submit-button"
              >
                {savingOverride ? "Saving…" : "Save price override"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Remove Price Override Confirmation Modal */}
      <Dialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removing) setRemoveTarget(null);
        }}
      >
        <DialogContent data-testid="remove-override-dialog">
          <DialogHeader>
            <DialogTitle>Remove price override</DialogTitle>
            <DialogDescription>
              {removeTarget
                ? `Remove ${removeTarget.upstream ? `upstream "${removeTarget.upstream}"` : "install-wide"} pricing for ${removeTarget.model}? Future requests will fall back to built-in prices or fail if unpriced.`
                : ""}
            </DialogDescription>
          </DialogHeader>

          {removeError && <Alert variant="danger">{removeError}</Alert>}

          <div className="flex justify-end gap-2 pt-3">
            <Button
              type="button"
              variant="outline"
              disabled={removing}
              onClick={() => setRemoveTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={removing}
              data-testid="confirm-remove-override"
              onClick={() => void handleConfirmRemove()}
            >
              {removing ? "Removing…" : "Remove override"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Bulk JSON/CSV Import Modal */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent data-testid="bulk-import-dialog" className="w-[min(95vw,48rem)]">
          <DialogHeader>
            <DialogTitle>Bulk import price overrides</DialogTitle>
            <DialogDescription>
              Paste or upload JSON or CSV overrides. Imports are atomic: if any row fails
              validation or references an unknown upstream, nothing is changed.
            </DialogDescription>
          </DialogHeader>

          <div className="mt-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-36">
                  <Select
                    value={importFormat}
                    onValueChange={(v) => setImportFormat(v as "auto" | "json" | "csv")}
                  >
                    <SelectTrigger aria-label="Import format" data-testid="bulk-import-format">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">Auto-detect</SelectItem>
                      <SelectItem value="json">JSON</SelectItem>
                      <SelectItem value="csv">CSV</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setImportFormat("json");
                    setImportText(JSON_IMPORT_SAMPLE);
                    setImportServerError(null);
                  }}
                >
                  JSON template
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setImportFormat("csv");
                    setImportText(CSV_IMPORT_SAMPLE);
                    setImportServerError(null);
                  }}
                >
                  CSV template
                </Button>
              </div>

              <label className="text-xs font-medium text-[var(--accent)] hover:underline cursor-pointer">
                Upload .json or .csv file
                <input
                  type="file"
                  accept=".json,.csv,application/json,text/csv"
                  className="sr-only"
                  onChange={(e) => void handleFileUpload(e)}
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bulk-import-input">JSON or CSV payload</Label>
              <textarea
                id="bulk-import-input"
                data-testid="bulk-import-textarea"
                rows={7}
                className="w-full rounded-md border border-[var(--border)] bg-[var(--card)] px-3 py-2 font-mono text-xs text-[var(--fg)] placeholder:text-[var(--muted-fg)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
                placeholder='JSON: [{"model":"custom","input_micro":1000000,"output_micro":2000000,"max_output":4096}] or CSV with header row'
                value={importText}
                onChange={(e) => {
                  setImportText(e.target.value);
                  setImportServerError(null);
                }}
              />
              <p className="text-xs text-[var(--muted-fg)]">
                CSV supports headers: <code>upstream,model,input_micro,output_micro,max_output</code>{" "}
                or <code>input_usd,output_usd</code> (leave <code>upstream</code> empty for
                install-wide).
              </p>
            </div>

            {importPreview && importPreview.errors.length > 0 && (
              <Alert variant="danger" data-testid="bulk-import-validation-errors">
                <p className="font-semibold mb-1">Validation errors</p>
                <ul className="list-disc pl-4 space-y-0.5 text-xs">
                  {importPreview.errors.slice(0, 10).map((err, i) => (
                    <li key={i}>{err}</li>
                  ))}
                  {importPreview.errors.length > 10 && (
                    <li>…and {importPreview.errors.length - 10} more errors</li>
                  )}
                </ul>
              </Alert>
            )}

            {importPreview &&
              importPreview.errors.length === 0 &&
              importPreview.overrides.length > 0 && (
                <div className="space-y-2" data-testid="bulk-import-preview">
                  <Alert variant="info">
                    Validated {importPreview.overrides.length}{" "}
                    {importPreview.overrides.length === 1 ? "override" : "overrides"} (
                    {importPreview.format.toUpperCase()}) ready for atomic import.
                  </Alert>
                  <div className="max-h-48 overflow-y-auto rounded-lg border border-[var(--border)]">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 uppercase text-[var(--muted-fg)]">
                        <tr>
                          <th className="px-2.5 py-2">Scope</th>
                          <th className="px-2.5 py-2">Model</th>
                          <th className="px-2.5 py-2">Input / 1M</th>
                          <th className="px-2.5 py-2">Output / 1M</th>
                          <th className="px-2.5 py-2">Max out</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border)]">
                        {importPreview.overrides.map((item) => (
                          <tr key={`${item.upstream ?? ""}::${item.model}`}>
                            <td className="px-2.5 py-1.5">
                              {item.upstream || "Install-wide"}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono">{item.model}</td>
                            <td className="px-2.5 py-1.5 tabular-nums">
                              {formatMicroRateUSD(item.input_micro)} ({formatMicroInt(item.input_micro)})
                            </td>
                            <td className="px-2.5 py-1.5 tabular-nums">
                              {formatMicroRateUSD(item.output_micro)} ({formatMicroInt(item.output_micro)})
                            </td>
                            <td className="px-2.5 py-1.5 tabular-nums">
                              {item.max_output.toLocaleString("en-US")}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

            {importServerError && (
              <Alert variant="danger" data-testid="bulk-import-server-error">
                {importServerError}
              </Alert>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                disabled={importing}
                onClick={() => setImportOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                data-testid="bulk-import-submit"
                disabled={
                  importing ||
                  !importPreview ||
                  importPreview.errors.length > 0 ||
                  importPreview.overrides.length === 0
                }
                onClick={() => void handleConfirmImport()}
              >
                {importing ? "Importing…" : "Import all atomically"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
