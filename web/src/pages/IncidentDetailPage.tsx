import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Bell,
  CheckCircle2,
  Circle,
  Clock,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import {
  ShowOnceSecretModal,
  type ShowOnceSecretEntry,
} from "../components/ShowOnceSecretModal.tsx";
import {
  formatRelativeTime,
  keyLabel,
  ruleText,
  rulesText,
  sentence,
  sanitizeUntrustedText,
} from "../components/overview/overviewLogic.ts";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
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
import { useShowOnceSecret, useTransientSecretClear } from "../hooks/useShowOnceSecret.ts";
import { cn } from "../lib/cn.ts";
import { buildKeySnippets, type KeySnippets } from "../lib/snippets.ts";
import {
  incidentStateBadge,
  severityBadgeVariant,
  severityLabel,
} from "./OverviewPage.tsx";
import {
  OFFER_LABELS,
  actionLabel,
  buildIncidentChecklist,
  buildSightingRawRows,
  buildSightingSentences,
  candidateDisplayLabel,
  candidateRequestKind,
  formatExactTimestamp,
  groupSightings,
  isOldSecretOnly,
  whoHeardChannels,
  type ChecklistOffer,
  type ChecklistStep,
} from "./incidentChecklist.ts";

type Key = components["schemas"]["Key"];
type Credential = components["schemas"]["Credential"];
type KnownSourceCandidate = components["schemas"]["KnownSourceCandidate"];

interface SecretModalPayload {
  title: string;
  description: string;
  secret?: string;
  secretLabel?: string;
  snippets?: KeySnippets;
  extraNotes?: Array<{ label: string; value: string }>;
  secrets?: ShowOnceSecretEntry[];
}

const GRACE_OPTIONS = [
  { value: "0", label: "Stop it at once (recommended for leaks)", seconds: 0 },
  { value: "3600", label: "1 hour grace period", seconds: 3600 },
  { value: "86400", label: "24 hours grace period", seconds: 86_400 },
  { value: "604800", label: "7 days grace period", seconds: 604_800 },
] as const;

const SHOWN_SIGHTINGS_LIMIT = 3;

function stepStateBadge(state: ChecklistStep["state"]): {
  label: string;
  variant: "accent" | "success" | "warn" | "neutral";
} {
  switch (state) {
    case "done":
      return { label: "Done", variant: "success" };
    case "current":
      return { label: "Now", variant: "accent" };
    case "passed":
      return { label: "Not done", variant: "warn" };
    case "skipped":
      return { label: "Not taken", variant: "neutral" };
    case "ahead":
      return { label: "To do", variant: "neutral" };
  }
}

function keyStatusBadge(key: Key): {
  label: string;
  variant: "success" | "warn" | "neutral";
} {
  if (key.status === "active" && key.expired) {
    return { label: "Expired", variant: "neutral" };
  }
  switch (key.status) {
    case "active":
      return { label: "Active", variant: "success" };
    case "disabled":
      return { label: "Disabled", variant: "warn" };
    case "revoked":
      return { label: "Revoked", variant: "neutral" };
    default:
      return { label: key.status, variant: "neutral" };
  }
}

export function IncidentDetailPage() {
  const { id: idParam = "" } = useParams();
  const parsedID = /^[1-9]\d*$/.test(idParam) ? Number.parseInt(idParam, 10) : Number.NaN;
  const validID = Number.isSafeInteger(parsedID) && parsedID > 0;

  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [activeOffer, setActiveOffer] = useState<ChecklistOffer | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [showAllSightings, setShowAllSightings] = useState(false);

  // Action dialog states
  const [thisWasMeScope, setThisWasMeScope] = useState<"this-key" | "every-key" | "none">(
    "this-key",
  );
  const [expectedCandidates, setExpectedCandidates] = useState<
    Array<{ kind: string; value: string }>
  >([]);
  const [selectedCandidateKeys, setSelectedCandidateKeys] = useState<string[]>([]);
  const [thisWasMeLabel, setThisWasMeLabel] = useState("");
  const [graceChoice, setGraceChoice] = useState("0");
  const [revokeConfirmText, setRevokeConfirmText] = useState("");
  const [compromiseConfirmName, setCompromiseConfirmName] = useState("");
  const [compromiseSecret, setCompromiseSecret] = useState("");
  const [resolveAs, setResolveAs] = useState<"confirmed" | "false_positive">("confirmed");

  const secretModal = useShowOnceSecret<SecretModalPayload>(null);

  useTransientSecretClear(() => {
    setCompromiseSecret("");
  });

  const incidentQuery = useQuery({
    queryKey: ["incident", parsedID],
    enabled: validID,
    queryFn: () => api.v1.get("/admin/v1/incidents/{id}", { path: { id: parsedID } }),
  });

  const detail = incidentQuery.data;
  const keyID = detail?.key_id ?? "";

  const keyQuery = useQuery({
    queryKey: ["key", keyID],
    enabled: Boolean(keyID),
    queryFn: () => api.v1.get("/admin/v1/keys/{id}", { path: { id: keyID } }),
  });

  const isCanary = keyQuery.data?.kind === "canary";

  const canaryQuery = useQuery({
    queryKey: ["canary", keyID],
    enabled: Boolean(keyID) && isCanary,
    queryFn: () => api.v1.get("/admin/v1/canaries/{id}", { path: { id: keyID } }),
  });

  const upstreamsQuery = useQuery({
    queryKey: ["upstreams"],
    enabled: Boolean(detail) && !isCanary,
    queryFn: () => api.v1.get("/admin/v1/upstreams"),
  });

  const keysListQuery = useQuery({
    queryKey: ["keys"],
    enabled: Boolean(detail) && !isCanary,
    queryFn: () => api.v1.get("/admin/v1/keys", { query: {} }),
  });

  const channelsQuery = useQuery({
    queryKey: ["channels"],
    enabled: Boolean(detail),
    queryFn: () => api.v1.get("/admin/v1/channels"),
  });

  const clientPlacesQuery = useQuery({
    queryKey: ["key", keyID, "places", "client"],
    enabled: Boolean(keyID) && !isCanary,
    queryFn: () =>
      api.v1.get("/admin/v1/keys/{id}/places", {
        path: { id: keyID },
        query: { kind: "client" },
      }),
  });

  const key = keyQuery.data;
  const upstream = (upstreamsQuery.data?.upstreams ?? []).find(
    (u) => u.id === key?.upstream_id,
  );
  let credential: Credential | null = null;
  if (key?.credential_id && upstreamsQuery.data) {
    for (const u of upstreamsQuery.data.upstreams) {
      const match = (u.credentials ?? []).find((c) => c.id === key.credential_id);
      if (match) {
        credential = match;
        break;
      }
    }
  }

  const selectableCandidates = (detail?.known_source_candidates ?? []).filter(
    (c) => !c.withheld && candidateRequestKind(c.kind) !== null,
  );

  const openActionModal = (offer: ChecklistOffer) => {
    setActionError(null);
    setGraceChoice("0");
    setRevokeConfirmText("");
    setCompromiseConfirmName("");
    setCompromiseSecret("");
    setResolveAs("confirmed");
    if (offer === "this-was-me") {
      setExpectedCandidates(
        selectableCandidates.map((c) => ({ kind: c.kind, value: c.value ?? "" })),
      );
      setSelectedCandidateKeys(
        selectableCandidates.map((c) => `${c.kind}:${c.value ?? ""}`),
      );
      setThisWasMeScope(selectableCandidates.length > 0 ? "this-key" : "none");
      setThisWasMeLabel("");
    }
    setActiveOffer(offer);
  };

  const closeActionModal = () => {
    setActiveOffer(null);
    setActionError(null);
    setRevokeConfirmText("");
    setCompromiseConfirmName("");
    setCompromiseSecret("");
  };

  const refreshAll = async () => {
    await queryClient.invalidateQueries();
  };

  const ackMutation = useMutation({
    mutationFn: () =>
      api.v1.post("/admin/v1/incidents/{id}/acknowledge", { path: { id: parsedID } }),
    onSuccess: async () => {
      closeActionModal();
      setStatusMessage(
        isCanary
          ? "Incident acknowledged. Further canary uses still alert at most once every 10 minutes."
          : "Incident acknowledged. Repeat firings stop alerting.",
      );
      await refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Could not acknowledge incident.");
    },
  });

  const thisWasMeMutation = useMutation({
    mutationFn: (body: components["schemas"]["ThisWasMeRequest"]) =>
      api.v1.post("/admin/v1/incidents/{id}/this-was-me", {
        path: { id: parsedID },
        body,
      }),
    onSuccess: async (res) => {
      closeActionModal();
      const parts = ["Resolved as a false positive."];
      if (res.added.length > 0) {
        parts.push(
          `${res.added.length} known ${res.added.length === 1 ? "source" : "sources"} added.`,
        );
      }
      if (res.already_known && res.already_known > 0) {
        parts.push(`${res.already_known} already known.`);
      }
      if (res.withheld_networks && res.withheld_networks > 0) {
        parts.push(
          `${res.withheld_networks} ${res.withheld_networks === 1 ? "network was" : "networks were"} withheld because client addresses are off.`,
        );
      }
      setStatusMessage(parts.join(" "));
      await refreshAll();
    },
    onError: (err) => {
      setActionError(
        err instanceof ApiError ? err.message : "Could not resolve as 'this was me'.",
      );
    },
  });

  const disableMutation = useMutation({
    mutationFn: () =>
      api.v1.post("/admin/v1/keys/{id}/disable", {
        path: { id: keyID },
        body: detail?.state !== "resolved" ? { incident_id: parsedID } : {},
      }),
    onSuccess: async () => {
      closeActionModal();
      setStatusMessage("Virtual key disabled. kman refuses every request with it.");
      await refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Could not disable key.");
    },
  });

  const enableMutation = useMutation({
    mutationFn: () =>
      api.v1.post("/admin/v1/keys/{id}/enable", {
        path: { id: keyID },
      }),
    onSuccess: async () => {
      closeActionModal();
      setStatusMessage("Virtual key enabled.");
      await refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Could not enable key.");
    },
  });

  const rotateMutation = useMutation({
    mutationFn: (graceSeconds: number) =>
      api.v1.post("/admin/v1/keys/{id}/rotate", {
        path: { id: keyID },
        body: {
          grace_seconds: graceSeconds,
          incident_id: detail?.state !== "resolved" ? parsedID : undefined,
        },
      }),
    onSuccess: async (rotated) => {
      closeActionModal();
      const label = keyLabel(rotated.key.name, "", rotated.key.id);
      const description = rotated.previous_valid_until
        ? `The old secret keeps working until ${formatExactTimestamp(rotated.previous_valid_until)}. Update your apps before then.${rotated.key.status === "disabled" ? " The key is still disabled: enable it when ready." : ""}`
        : `The old secret stopped working at once. Update every app that uses this key.${rotated.key.status === "disabled" ? " The key is still disabled: enable it when ready." : ""}`;

      const seenClients = new Set(
        (detail?.detections ?? [])
          .map((d) => d.evidence.client)
          .filter((c): c is string => Boolean(c)),
      );
      const programs = (clientPlacesQuery.data?.places ?? [])
        .filter((p) => p.requests > 0 || p.refused > (p.without_secret ?? 0))
        .slice(0, 8)
        .map((p) =>
          seenClients.has(p.value) ? `${p.value} (seen in this incident)` : p.value,
        );

      const extraNotes: Array<{ label: string; value: string }> = [];
      if (rotated.sdk_env) {
        extraNotes.push({ label: "SDK environment variable", value: rotated.sdk_env });
      }
      if (rotated.key.note) {
        extraNotes.push({ label: "Key note", value: sanitizeUntrustedText(rotated.key.note) });
      }
      if (rotated.key.tags.length > 0) {
        extraNotes.push({ label: "Tags", value: rotated.key.tags.join(", ") });
      }
      if (programs.length > 0) {
        extraNotes.push({ label: "Programs seen using it", value: programs.join(", ") });
      }

      const snippets =
        upstream?.base_url
          ? buildKeySnippets({
              secret: rotated.secret,
              baseURL: upstream.base_url,
              sdkEnv: rotated.sdk_env ?? upstream.sdk_env,
              profile: upstream.profile,
            })
          : undefined;

      secretModal.present({
        title: `New secret for ${label}`,
        description,
        secretLabel: "Virtual key",
        secret: rotated.secret,
        snippets,
        extraNotes,
      });
      setStatusMessage("Virtual key rotated.");
      await refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Could not rotate key.");
    },
  });

  const revokeMutation = useMutation({
    mutationFn: () =>
      api.v1.post("/admin/v1/keys/{id}/revoke", {
        path: { id: keyID },
        body: detail?.state !== "resolved" ? { incident_id: parsedID } : {},
      }),
    onSuccess: async () => {
      closeActionModal();
      setStatusMessage("Virtual key revoked permanently.");
      await refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Could not revoke key.");
    },
  });

  const compromiseMutation = useMutation({
    mutationFn: ({ ref, secret }: { ref: string; secret: string }) =>
      api.v1.post("/admin/v1/credentials/{ref}/compromise", {
        path: { ref },
        body: {
          secret,
          incident_id: detail?.state !== "resolved" ? parsedID : undefined,
        },
      }),
    onSuccess: async (res) => {
      setCompromiseSecret("");
      closeActionModal();
      if (res.rotated_keys.length === 0) {
        setStatusMessage("Credential replaced. No active virtual keys used it.");
      } else {
        const count = res.rotated_keys.length;
        secretModal.present({
          title: `New secrets for ${count} ${count === 1 ? "key" : "keys"} on ${sanitizeUntrustedText(res.credential.name)}`,
          description: `The old secrets stopped working at once. Save ${count === 1 ? "this secret" : `all ${count} secrets`} before closing.`,
          secrets: res.rotated_keys.map((item) => {
            const meta: Array<{ label: string; value: string }> = [];
            if (item.sdk_env) meta.push({ label: "SDK env", value: item.sdk_env });
            if (item.key.note) {
              meta.push({ label: "Note", value: sanitizeUntrustedText(item.key.note) });
            }
            return {
              id: item.key.id,
              label: keyLabel(item.key.name, "", item.key.id),
              badge: item.key.status === "disabled" ? "disabled" : undefined,
              secret: item.secret,
              meta,
            };
          }),
        });
        setStatusMessage(
          `Credential replaced and ${count} virtual ${count === 1 ? "key" : "keys"} rotated.`,
        );
      }
      await refreshAll();
    },
    onError: (err) => {
      setCompromiseSecret("");
      setActionError(
        err instanceof ApiError ? err.message : "Could not replace credential.",
      );
    },
  });

  const resolveMutation = useMutation({
    mutationFn: (as: "confirmed" | "false_positive") =>
      api.v1.post("/admin/v1/incidents/{id}/resolve", {
        path: { id: parsedID },
        body: { as },
      }),
    onSuccess: async (_res, as) => {
      closeActionModal();
      setStatusMessage(
        as === "false_positive"
          ? "Incident resolved as a false positive."
          : "Incident resolved as confirmed.",
      );
      await refreshAll();
    },
    onError: (err) => {
      setActionError(err instanceof ApiError ? err.message : "Could not resolve incident.");
    },
  });

  if (!validID || (incidentQuery.error instanceof ApiError && incidentQuery.error.status === 404)) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>No such incident</CardTitle>
          <CardDescription>
            There is no incident matching this address.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild variant="primary">
            <Link to="/">Go to Overview</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (incidentQuery.isLoading || !detail || (keyQuery.isLoading && !key)) {
    return (
      <Card>
        <CardContent className="py-8 text-sm text-[var(--muted-fg)]">
          Loading incident #{idParam}…
        </CardContent>
      </Card>
    );
  }

  if (incidentQuery.error || !key) {
    const err = incidentQuery.error ?? keyQuery.error;
    return (
      <Alert variant="danger">
        Could not load incident #{parsedID}:{" "}
        {err instanceof Error ? err.message : "Unexpected error"}
      </Alert>
    );
  }

  const displayName = keyLabel(detail.key_name, detail.planted, detail.key_id);
  const incState = incidentStateBadge(detail);
  const keyBadge =
    isCanary && canaryQuery.data?.state === "fired" && key.status === "active"
      ? { label: "Fired", variant: "danger" as const }
      : keyStatusBadge(key);
  const checklist = buildIncidentChecklist({
    incident: detail,
    key,
    isCanary,
    credential,
    canaryPlanted: canaryQuery.data?.planted ?? detail.planted,
    canaryState: canaryQuery.data?.state,
  });

  const sightings = groupSightings(detail.detections);
  const visibleSightings = showAllSightings
    ? sightings
    : sightings.slice(0, SHOWN_SIGHTINGS_LIMIT);
  const channels = channelsQuery.data?.channels ?? [];
  const channelHeard = whoHeardChannels(channels, detail.severity, detail.last_fired_at);
  const oldSecretOnly = isOldSecretOnly(detail);

  const affectedKeysForCompromise = credential
    ? (keysListQuery.data?.keys ?? []).filter(
        (k) => k.credential_id === credential.id && k.status !== "revoked",
      )
    : [];
  const expectedKeyName = key.name || key.id;

  const handleThisWasMeSubmit = (e: FormEvent) => {
    e.preventDefault();
    setActionError(null);
    if (isCanary) {
      setActionError("Known sources cannot be added for canary keys.");
      return;
    }
    const chosenCandidates = selectableCandidates
      .filter((c) => selectedCandidateKeys.includes(`${c.kind}:${c.value ?? ""}`))
      .map((c) => ({ kind: c.kind, value: c.value ?? "" }));
    const chosenKinds = Array.from(
      new Set(
        selectableCandidates
          .filter((c) => selectedCandidateKeys.includes(`${c.kind}:${c.value ?? ""}`))
          .map((c) => candidateRequestKind(c.kind))
          .filter((k): k is NonNullable<typeof k> => k !== null),
      ),
    );
    const shouldAdd = thisWasMeScope !== "none" && !oldSecretOnly && chosenCandidates.length > 0;
    const expected = expectedCandidates.length > 0 ? expectedCandidates : undefined;
    thisWasMeMutation.mutate(
      shouldAdd
        ? {
            add_known_sources: true,
            install_wide: thisWasMeScope === "every-key",
            kinds: chosenKinds,
            expected_candidates: expected,
            selected_candidates: chosenCandidates,
            label: thisWasMeLabel.trim() || undefined,
          }
        : {
            add_known_sources: false,
            expected_candidates: expected,
          },
    );
  };

  const handleCompromiseSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!credential) return;
    setActionError(null);
    const secret = compromiseSecret.trim();
    if (!secret) {
      setActionError("Paste the new credential secret created after revoking the leaked one.");
      return;
    }
    if (compromiseConfirmName !== credential.name) {
      setActionError(`Type ${credential.name} to confirm credential replacement.`);
      return;
    }
    compromiseMutation.mutate({ ref: credential.id, secret });
  };

  const toggleCandidate = (candidate: KnownSourceCandidate, checked: boolean) => {
    const keyStr = `${candidate.kind}:${candidate.value ?? ""}`;
    setSelectedCandidateKeys((prev) =>
      checked ? [...new Set([...prev, keyStr])] : prev.filter((k) => k !== keyStr),
    );
  };

  const anyActionBusy =
    ackMutation.isPending ||
    thisWasMeMutation.isPending ||
    disableMutation.isPending ||
    enableMutation.isPending ||
    rotateMutation.isPending ||
    revokeMutation.isPending ||
    compromiseMutation.isPending ||
    resolveMutation.isPending;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 text-xs text-[var(--muted-fg)]">
            <Link to="/" className="inline-flex items-center gap-1 hover:text-[var(--fg)]">
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Overview
            </Link>
            <span>/</span>
            <span>Incident #{detail.id}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight">
              <bdi>{displayName}</bdi>
            </h1>
            <Badge variant={severityBadgeVariant(detail.severity)}>
              {severityLabel(detail.severity)}
            </Badge>
            <Badge
              variant={detail.state === "open" ? "neutral" : incState.variant}
              data-testid="incident-state-badge"
            >
              {incState.label}
            </Badge>
            {detail.quiet && (
              <span className="text-xs text-[var(--muted-fg)]" title="No new detections for over an hour">
                · quiet for over an hour
              </span>
            )}
          </div>
          <p className="text-sm text-[var(--muted-fg)]">
            <bdi>{rulesText(detail.rules)}</bdi> ·{" "}
            {detail.detection_count}{" "}
            {detail.detection_count === 1 ? "detection" : "detections"} · opened{" "}
            {formatRelativeTime(detail.opened_at)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:flex-nowrap">
          <Button asChild size="sm" className="xl:hidden" data-testid="incident-jump-checklist">
            <a href="#incident-checklist">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Respond</span>
            </a>
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link to={`/feed?key=${encodeURIComponent(key.id)}`} data-testid="incident-live-traffic">
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Live traffic</span>
            </Link>
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link to={isCanary ? "/canaries" : `/keys/${encodeURIComponent(key.id)}`}>
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{isCanary ? "View canary keys" : "View virtual key"}</span>
            </Link>
          </Button>
        </div>
      </div>

      {statusMessage && (
        <Alert
          variant="success"
          data-testid="incident-status-toast"
          className="flex items-center justify-between gap-3"
        >
          <span>{statusMessage}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setStatusMessage(null)}
          >
            Dismiss
          </Button>
        </Alert>
      )}

      <div className="grid items-start gap-6 xl:grid-cols-5">
        <div className="space-y-6 xl:col-span-3">
          {/* Plain-English evidence first: read who and where before answering "Was this you?" */}
          <Card data-testid="incident-evidence">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>What happened</CardTitle>
                  <CardDescription>
                    {detail.detection_count > detail.detections.length
                      ? `Showing ${detail.detections.length} of ${detail.detection_count} recorded detections, grouped by sighting.`
                      : "Grouped detection sightings with underlying raw evidence."}
                  </CardDescription>
                </div>
                {sightings.length > SHOWN_SIGHTINGS_LIMIT && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setShowAllSightings((prev) => !prev)}
                  >
                    {showAllSightings
                      ? "Show top 3 sightings"
                      : `Show all ${sightings.length} sightings`}
                  </Button>
                )}
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {detail.addresses_withheld && (
                <Alert
                  variant="info"
                  data-testid="addresses-withheld-notice"
                  className="flex flex-wrap items-center justify-between gap-3"
                >
                  <span className="text-xs">
                    Client IP addresses and /24 or /64 networks are withheld because the{" "}
                    <strong className="font-semibold">Expose client addresses</strong> setting is off.
                  </span>
                  <Button asChild size="sm" variant="outline">
                    <Link to="/settings">Enable in Settings</Link>
                  </Button>
                </Alert>
              )}

              {visibleSightings.length === 0 ? (
                <p className="text-sm text-[var(--muted-fg)]">No detections recorded.</p>
              ) : (
                <div className="space-y-3">
                  {(() => {
                    const alreadySaid = new Set<string>();
                    return visibleSightings.map((sighting, idx) => {
                    const sentences = buildSightingSentences(sighting).filter((line) => {
                      if (alreadySaid.has(line)) return false;
                      alreadySaid.add(line);
                      return true;
                    });
                    const rawRows = buildSightingRawRows(sighting);
                    const whenText =
                      sighting.times === 1
                        ? formatRelativeTime(sighting.last)
                        : `${sighting.times} times, last ${formatRelativeTime(sighting.last)}`;
                    return (
                      <div
                        key={`${sighting.rule}-${idx}`}
                        data-testid="incident-sighting"
                        className="rounded-lg border border-[var(--border)] p-4 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Badge variant={severityBadgeVariant(sighting.severity)}>
                              {severityLabel(sighting.severity)}
                            </Badge>
                            <span className="text-xs font-medium text-[var(--muted-fg)]" title={sighting.rule}>
                              {sentence(ruleText(sighting.rule))}
                            </span>
                          </div>
                          <span className="text-xs text-[var(--muted-fg)]">{whenText}</span>
                        </div>

                        <div className="space-y-1 text-sm">
                          {sentences.map((line, lIdx) => (
                            <p key={lIdx}>
                              <bdi>{line}</bdi>
                            </p>
                          ))}
                        </div>

                        {rawRows.length > 0 && (
                          <details
                            data-testid="incident-raw-details"
                            className="group rounded-md bg-[var(--muted)]/60 border border-[var(--border)] px-3 py-2"
                          >
                            <summary className="cursor-pointer select-none text-[11px] font-semibold uppercase tracking-wide text-[var(--muted-fg)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)] rounded-sm">
                              Raw detection details
                            </summary>
                            <dl className="mt-1.5 grid gap-x-6 gap-y-1 sm:grid-cols-2 text-xs">
                              {rawRows.map(([k, v]) => (
                                <div key={k} className="flex flex-wrap gap-1.5">
                                  <dt className="font-medium text-[var(--muted-fg)]">{k}:</dt>
                                  <dd className="min-w-0 font-mono text-[var(--fg)] [overflow-wrap:anywhere]">
                                    <bdi>{v}</bdi>
                                  </dd>
                                </div>
                              ))}
                            </dl>
                          </details>
                        )}
                      </div>
                    );
                    });
                  })()}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Key & Alert delivery summary */}
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
            <Card>
              <CardHeader>
                <CardDescription>{isCanary ? "Canary key" : "Virtual key"}</CardDescription>
                <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
                  <span className="truncate">
                    <bdi>{displayName}</bdi>
                  </span>
                  <Badge variant={keyBadge.variant} data-testid="incident-key-status">
                    {keyBadge.label}
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-[var(--muted-fg)] space-y-1">
                {isCanary ? (
                  <p>
                    Planted at:{" "}
                    <span className="text-[var(--fg)] font-medium">
                      <bdi>
                        {sanitizeUntrustedText(
                          canaryQuery.data?.planted ?? detail.planted ?? "unspecified",
                        )}
                      </bdi>
                    </span>
                  </p>
                ) : (
                  <>
                    <p>
                      Key ID: <span className="font-mono text-[var(--fg)]">{key.id}</span>
                    </p>
                    {key.upstream && (
                      <p>
                        Upstream:{" "}
                        <span className="text-[var(--fg)]">
                          <bdi>{sanitizeUntrustedText(key.upstream)}</bdi>
                        </span>
                        {key.credential ? (
                          <>
                            {" · Credential: "}
                            <span className="text-[var(--fg)]">
                              <bdi>{sanitizeUntrustedText(key.credential)}</bdi>
                            </span>
                          </>
                        ) : null}
                      </p>
                    )}
                  </>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardDescription>Alert notifications</CardDescription>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Bell className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
                  <span>
                    {channels.length === 0
                      ? "Alerts are off (no channels)"
                      : channelHeard.heard
                        ? "Alert channel notified"
                        : channelHeard.addedSince
                          ? "Channel added after last detection"
                          : "No channel takes this severity"}
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-[var(--muted-fg)]">
                {channels.length === 0 ? (
                  <Link to="/alerts" className="text-[var(--accent)] hover:underline">
                    Configure Slack or webhook alert channels
                  </Link>
                ) : (
                  <Link to="/alerts" className="text-[var(--accent)] hover:underline">
                    Manage alert channels ({channels.length})
                  </Link>
                )}
              </CardContent>
            </Card>
          </div>
        </div>

        {/* Guided response: beside the evidence on wide screens, after it on narrow ones */}
        <Card id="incident-checklist" data-testid="incident-checklist" className="scroll-mt-16 xl:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
              <span>Guided response checklist</span>
            </CardTitle>
            <CardDescription>
              {isCanary
                ? "A canary is never used legitimately: find where it leaked, then resolve."
                : "Confirm whether this was you. If it was, step 2 closes the incident; if not, contain the key and resolve."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ol className="space-y-3">
              {checklist.map((step, index) => {
                const badge = stepStateBadge(step.state);
                const isCurrent = step.state === "current";
                return (
                  <li
                    key={step.id}
                    data-testid={`checklist-step-${step.id}`}
                    data-step-state={step.state}
                    className={cn(
                      "rounded-lg border p-4 transition-colors",
                      isCurrent
                        ? "border-[var(--accent)] bg-[var(--accent)]/5"
                        : step.state === "done"
                          ? "border-[var(--ok)]/30 bg-[var(--ok-bg)]/40"
                          : "border-[var(--border)] bg-[var(--card)]",
                    )}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="mt-0.5 shrink-0">
                          {step.state === "done" ? (
                            <CheckCircle2
                              className="h-5 w-5 text-[var(--ok)]"
                              aria-hidden="true"
                            />
                          ) : isCurrent ? (
                            <ShieldAlert
                              className="h-5 w-5 text-[var(--accent)]"
                              aria-hidden="true"
                            />
                          ) : (
                            <Circle
                              className="h-5 w-5 text-[var(--muted-fg)]"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-start gap-2">
                            <span className="pt-px text-xs font-mono text-[var(--muted-fg)]">
                              {index + 1}.
                            </span>
                            <h3 className="min-w-0 flex-1 font-semibold text-sm">{step.title}</h3>
                            <Badge variant={badge.variant}>{badge.label}</Badge>
                          </div>
                          <p className="text-sm text-[var(--muted-fg)]">{step.summary}</p>
                          {step.id === "planted" && detail.state === "resolved" && (
                            <p className="text-xs text-[var(--muted-fg)]">
                              The canary stays fired until you re-arm it on the{" "}
                              <Link to="/canaries" className="text-[var(--accent)] hover:underline">
                                Canary Keys
                              </Link>{" "}
                              page.
                            </p>
                          )}
                        </div>
                      </div>

                      {step.offers.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 shrink-0 pl-8">
                          {step.offers.map((offer) => {
                            const meta = OFFER_LABELS[offer];
                            // Only the step you are on gets a filled button; later steps stay quiet
                            // so the current action stands out.
                            const variant = !isCurrent
                              ? "outline"
                              : meta.danger
                                ? "danger"
                                : "primary";
                            return (
                              <Button
                                key={offer}
                                type="button"
                                size="sm"
                                variant={variant}
                                data-testid={`incident-action-${offer}`}
                                onClick={() => openActionModal(offer)}
                              >
                                {meta.label}
                              </Button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </CardContent>
        </Card>
      </div>

      {/* Chronological timeline */}
      <Card data-testid="incident-timeline">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>Timeline</span>
          </CardTitle>
          <CardDescription>
            Audited detections and operator actions recorded against this incident.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {detail.actions.length === 0 ? (
            <p className="text-sm text-[var(--muted-fg)]">No timeline entries recorded yet.</p>
          ) : (
            <ol className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
              {detail.actions.map((entry) => (
                <li
                  key={entry.id}
                  className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{actionLabel(entry.action)}</span>
                    <span className="text-xs text-[var(--muted-fg)]">
                      by <bdi>{sanitizeUntrustedText(entry.actor)}</bdi>
                    </span>
                    {entry.target_kind && entry.target_id && entry.target_kind !== "incident" && (
                      <span className="text-xs text-[var(--muted-fg)]">
                        on {entry.target_kind.replace(/_/g, " ")} <bdi className="font-mono">{entry.target_id}</bdi>
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-[var(--muted-fg)]">
                    {formatExactTimestamp(entry.time)}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </CardContent>
      </Card>

      {/* Action Confirmation Modals */}
      <Dialog
        open={activeOffer === "acknowledge"}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-acknowledge-dialog">
          <DialogHeader>
            <DialogTitle>Acknowledge incident #{detail.id}?</DialogTitle>
            <DialogDescription>
              Marks the incident as seen and tells kman you are handling it.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 space-y-4 text-sm">
            {actionError && <Alert variant="danger">{actionError}</Alert>}
            <ul className="list-disc pl-5 space-y-1 text-[var(--muted-fg)]">
              <li>
                {isCanary
                  ? "Marks the incident as seen. Further canary uses still alert at most once every 10 minutes."
                  : "Repeats stop alerting; a higher severity or a new rule still alerts."}
              </li>
              <li>An acknowledged incident never expires automatically.</li>
              <li>The key keeps its current state and the incident stays open.</li>
            </ul>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeActionModal}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={anyActionBusy}
                onClick={() => ackMutation.mutate()}
              >
                {ackMutation.isPending ? "Acknowledging…" : "Confirm acknowledge"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={activeOffer === "this-was-me"}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-this-was-me-dialog">
          <DialogHeader>
            <DialogTitle>Was this you?</DialogTitle>
            <DialogDescription>
              Resolves incident #{detail.id} as a false positive and optionally records observed
              places as known sources.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleThisWasMeSubmit} className="mt-4 space-y-4 text-sm">
            {actionError && <Alert variant="danger">{actionError}</Alert>}

            {isCanary ? (
              <Alert variant="warn">
                Known sources cannot be added for canary keys. Nothing legitimate uses a canary.
              </Alert>
            ) : oldSecretOnly ? (
              <Alert variant="info">
                This incident only saw a retired secret. No known source will be added so future
                uses of the old secret continue raising alerts.
              </Alert>
            ) : detail.known_source_candidates.length > 0 ? (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="this-was-me-scope">Known source scope</Label>
                  <Select
                    value={thisWasMeScope}
                    onValueChange={(v) =>
                      setThisWasMeScope(v as "this-key" | "every-key" | "none")
                    }
                  >
                    <SelectTrigger id="this-was-me-scope" aria-label="Known source scope">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="this-key">Add selected places for this key</SelectItem>
                      <SelectItem value="every-key">Add selected places for every key</SelectItem>
                      <SelectItem value="none">Resolve without adding known sources</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {thisWasMeScope !== "none" && (
                  <>
                    <div className="space-y-2 rounded-lg border border-[var(--border)] p-3">
                      <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted-fg)]">
                        Observed places
                      </p>
                      {detail.known_source_candidates.map((cand, idx) => {
                        const keyStr = `${cand.kind}:${cand.value ?? ""}`;
                        const isChecked =
                          !cand.withheld && selectedCandidateKeys.includes(keyStr);
                        const boxId = `cand-${idx}`;
                        return (
                          <div key={`${keyStr}-${idx}`} className="flex items-start gap-2.5">
                            <Checkbox
                              id={boxId}
                              checked={isChecked}
                              disabled={Boolean(cand.withheld)}
                              onCheckedChange={(val) =>
                                toggleCandidate(cand, Boolean(val))
                              }
                            />
                            <Label
                              htmlFor={boxId}
                              className="text-xs leading-snug cursor-pointer"
                            >
                              <bdi>{candidateDisplayLabel(cand)}</bdi>
                            </Label>
                          </div>
                        );
                      })}
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="this-was-me-label">Known source label (optional)</Label>
                      <Input
                        id="this-was-me-label"
                        placeholder={`this was me: incident ${detail.id}`}
                        value={thisWasMeLabel}
                        onChange={(e) => setThisWasMeLabel(e.target.value)}
                      />
                    </div>
                  </>
                )}
              </div>
            ) : (
              <p className="text-xs text-[var(--muted-fg)]">
                No new place candidates were recorded to add as known sources.
              </p>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={closeActionModal}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={anyActionBusy || isCanary}
              >
                {thisWasMeMutation.isPending ? "Saving…" : "Confirm yes, this was me"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={activeOffer === "disable"}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-disable-dialog">
          <DialogHeader>
            <DialogTitle>Disable {displayName}?</DialogTitle>
            <DialogDescription>
              Refuses every request using this key from the next request on.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 space-y-4 text-sm">
            {actionError && <Alert variant="danger">{actionError}</Alert>}
            <ul className="list-disc pl-5 space-y-1 text-[var(--muted-fg)]">
              <li>You can re-enable the key whenever you like.</li>
              <li>Its secret, policy, spend, and history remain intact.</li>
              {detail.state !== "resolved" && <li>The incident stays open until resolved.</li>}
            </ul>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeActionModal}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={anyActionBusy}
                onClick={() => disableMutation.mutate()}
              >
                {disableMutation.isPending ? "Disabling…" : "Confirm disable key"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={activeOffer === "enable"}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-enable-dialog">
          <DialogHeader>
            <DialogTitle>Enable {displayName}?</DialogTitle>
            <DialogDescription>
              Allows this virtual key to forward requests again.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 space-y-4 text-sm">
            {actionError && <Alert variant="danger">{actionError}</Alert>}
            <p className="text-[var(--muted-fg)]">
              Its secret does not change. If the old secret may have leaked, rotate or revoke the
              key instead.
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeActionModal}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={anyActionBusy}
                onClick={() => enableMutation.mutate()}
              >
                {enableMutation.isPending ? "Enabling…" : "Confirm enable key"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={activeOffer === "rotate"}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-rotate-dialog">
          <DialogHeader>
            <DialogTitle>Rotate {displayName}?</DialogTitle>
            <DialogDescription>
              Generates a new virtual key secret shown once. The key ID, policy, spend, and
              history remain the same.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 space-y-4 text-sm">
            {actionError && <Alert variant="danger">{actionError}</Alert>}
            {oldSecretOnly && (
              <Alert variant="warn">
                This incident only saw an already-retired secret. Rotating again replaces the
                secret your live apps use right now.
              </Alert>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="rotate-grace-select">Old secret grace period</Label>
              <Select value={graceChoice} onValueChange={setGraceChoice}>
                <SelectTrigger id="rotate-grace-select" aria-label="Old secret grace period">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GRACE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {detail.state !== "resolved" && (
              <p className="text-xs text-[var(--muted-fg)]">
                Rotating resolves incident #{detail.id} as confirmed.
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeActionModal}>
                Cancel
              </Button>
              <Button
                type="button"
                variant={graceChoice === "0" ? "danger" : "primary"}
                disabled={anyActionBusy}
                onClick={() => {
                  const chosen = GRACE_OPTIONS.find((g) => g.value === graceChoice);
                  rotateMutation.mutate(chosen?.seconds ?? 0);
                }}
              >
                {rotateMutation.isPending ? "Rotating…" : "Confirm rotate key"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={activeOffer === "revoke"}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-revoke-dialog">
          <DialogHeader>
            <DialogTitle>Revoke {displayName} permanently?</DialogTitle>
            <DialogDescription>
              Ends this key permanently. Every request using it will be refused, and it can never
              be re-enabled.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (revokeConfirmText !== expectedKeyName) return;
              revokeMutation.mutate();
            }}
            className="mt-4 space-y-4 text-sm"
          >
            {actionError && <Alert variant="danger">{actionError}</Alert>}
            <ul className="list-disc pl-5 space-y-1 text-[var(--muted-fg)]">
              <li>Other virtual keys and the upstream credential are not touched.</li>
              <li>Its spend and audit history stay.</li>
              {detail.state !== "resolved" && (
                <li>Resolves incident #{detail.id} as confirmed.</li>
              )}
            </ul>
            <div className="space-y-1.5">
              <Label htmlFor="revoke-confirm-name">
                Type <code>{expectedKeyName}</code> to confirm
              </Label>
              <Input
                id="revoke-confirm-name"
                data-testid="revoke-confirm-input"
                value={revokeConfirmText}
                onChange={(e) => setRevokeConfirmText(e.target.value)}
                autoComplete="off"
                required
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeActionModal}>
                Cancel
              </Button>
              <Button
                type="submit"
                variant="danger"
                disabled={anyActionBusy || revokeConfirmText !== expectedKeyName}
              >
                {revokeMutation.isPending ? "Revoking…" : "Revoke permanently"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={activeOffer === "compromise" && credential !== null}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-compromise-dialog">
          <DialogHeader>
            <DialogTitle>
              Replace leaked credential {credential ? sanitizeUntrustedText(credential.name) : ""}?
            </DialogTitle>
            <DialogDescription>
              Revoke the leaked secret at your upstream first, generate a replacement there, and
              paste the new credential secret below.
            </DialogDescription>
          </DialogHeader>
          {credential && (
            <form onSubmit={handleCompromiseSubmit} className="mt-4 space-y-4 text-sm">
              {actionError && <Alert variant="danger">{actionError}</Alert>}
              <Alert variant="warn" className="text-xs space-y-1">
                <p className="font-medium flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {affectedKeysForCompromise.length === 0
                      ? "No active virtual keys currently use this credential."
                      : `This immediately rotates ${affectedKeysForCompromise.length} virtual ${affectedKeysForCompromise.length === 1 ? "key" : "keys"} with no grace period:`}
                  </span>
                </p>
                {affectedKeysForCompromise.length > 0 && (
                  <p>
                    {affectedKeysForCompromise
                      .map((k) => keyLabel(k.name, "", k.id))
                      .join(", ")}
                  </p>
                )}
              </Alert>

              <div className="space-y-1.5">
                <Label htmlFor="compromise-new-secret">New credential secret</Label>
                <Input
                  id="compromise-new-secret"
                  data-testid="compromise-new-secret"
                  type="password"
                  autoComplete="off"
                  placeholder="Paste replacement credential secret…"
                  value={compromiseSecret}
                  onChange={(e) => setCompromiseSecret(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="compromise-confirm-name">
                  Type <code>{credential.name}</code> to confirm
                </Label>
                <Input
                  id="compromise-confirm-name"
                  data-testid="compromise-confirm-name"
                  autoComplete="off"
                  value={compromiseConfirmName}
                  onChange={(e) => setCompromiseConfirmName(e.target.value)}
                  required
                />
              </div>

              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={closeActionModal}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="danger"
                  disabled={
                    anyActionBusy ||
                    compromiseConfirmName !== credential.name ||
                    compromiseSecret.trim() === ""
                  }
                >
                  {compromiseMutation.isPending
                    ? "Replacing…"
                    : affectedKeysForCompromise.length > 0
                      ? `Replace & rotate ${affectedKeysForCompromise.length} ${affectedKeysForCompromise.length === 1 ? "key" : "keys"}`
                      : "Replace credential"}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={activeOffer === "resolve"}
        onOpenChange={(open) => {
          if (!open) closeActionModal();
        }}
      >
        <DialogContent data-testid="confirm-resolve-dialog">
          <DialogHeader>
            <DialogTitle>Resolve incident #{detail.id}?</DialogTitle>
            <DialogDescription>
              Choose how this incident ended. A resolved incident cannot be reopened.
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 space-y-4 text-sm">
            {actionError && <Alert variant="danger">{actionError}</Alert>}
            <div className="space-y-1.5">
              <Label htmlFor="resolve-as-select">Resolution</Label>
              <Select
                value={resolveAs}
                onValueChange={(v) => setResolveAs(v as "confirmed" | "false_positive")}
              >
                <SelectTrigger id="resolve-as-select" aria-label="Resolution">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="confirmed">Confirmed (real leak or abuse)</SelectItem>
                  <SelectItem value="false_positive">False positive (not a problem)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <p className="text-xs text-[var(--muted-fg)]">
              {isCanary
                ? "Resolving keeps the canary in its fired state until you reset it on the Canary Keys page."
                : resolveAs === "confirmed"
                  ? "Confirmed resolution drops anything held out of the key's baseline. The key keeps its current status."
                  : "False positive lets the observed places back into the key's baseline. The key keeps its current status."}
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeActionModal}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={anyActionBusy}
                onClick={() => resolveMutation.mutate(resolveAs)}
              >
                {resolveMutation.isPending
                  ? "Resolving…"
                  : resolveAs === "false_positive"
                    ? "Resolve as false positive"
                    : "Resolve as confirmed"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Show-once modal for rotated virtual key(s) */}
      <ShowOnceSecretModal
        secret={secretModal.value?.secret ?? null}
        secrets={secretModal.value?.secrets ?? null}
        onClear={secretModal.clear}
        title={secretModal.value?.title ?? ""}
        description={secretModal.value?.description}
        secretLabel={secretModal.value?.secretLabel}
        snippets={secretModal.value?.snippets}
        extraNotes={secretModal.value?.extraNotes}
      />
    </div>
  );
}
