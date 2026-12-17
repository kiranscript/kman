import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Ban,
  CheckCircle2,
  PauseCircle,
  Pencil,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { ShowOnceSecretModal } from "../components/ShowOnceSecretModal.tsx";
import { KeyGauges } from "../components/keys/KeyGauges.tsx";
import {
  DisableKeyDialog,
  EditKeyMetadataDialog,
  EnableKeyDialog,
  RevokeKeyDialog,
  RotateKeyDialog,
} from "../components/keys/KeyLifecycleDialogs.tsx";
import { KeyRiskBadges, KeyStatusBadge } from "../components/keys/KeyStatusBadges.tsx";
import { KeyTrafficTabs } from "../components/keys/KeyTrafficTabs.tsx";
import { KeyUsageCharts } from "../components/keys/KeyUsageCharts.tsx";
import { PolicyEditor } from "../components/keys/PolicyEditor.tsx";
import { rulesText, sentence } from "../components/overview/overviewLogic.ts";
import { formatDateTime } from "../lib/format.ts";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";
import { useShowOnceSecret } from "../hooks/useShowOnceSecret.ts";
import { computeKeyRisks } from "../lib/policyBuilder.ts";
import { buildKeySnippets, type KeySnippets } from "../lib/snippets.ts";

type Key = components["schemas"]["Key"];
type RotatedKey = components["schemas"]["RotatedKey"];

interface RevealedRotatedSecret {
  title: string;
  description: string;
  secret: string;
  snippets?: KeySnippets;
}

export function KeyDetailPage() {
  const { id = "" } = useParams();
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [editOpen, setEditOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [enableOpen, setEnableOpen] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);

  const rotatedModal = useShowOnceSecret<RevealedRotatedSecret>(null);

  const keyQuery = useQuery({
    queryKey: ["key", id],
    queryFn: () => api.v1.get("/admin/v1/keys/{id}", { path: { id } }),
    enabled: Boolean(id),
  });

  // Deep links such as Exposure's "Lock to addresses" land on the policy editor.
  const { hash } = useLocation();
  const keyLoaded = Boolean(keyQuery.data);
  useEffect(() => {
    if (!keyLoaded || !hash) return;
    const target = document.getElementById(hash.slice(1));
    target?.scrollIntoView({ block: "start" });
  }, [hash, keyLoaded]);

  const upstreamsQuery = useQuery({
    queryKey: ["upstreams"],
    queryFn: () => api.v1.get("/admin/v1/upstreams"),
  });

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.v1.get("/admin/v1/settings"),
  });

  const isStandardKey = keyQuery.data !== undefined && keyQuery.data.kind !== "canary";
  const exposeClientAddresses = Boolean(settingsQuery.data?.expose_client_addresses);

  const placesQuery = useQuery({
    queryKey: ["key-places", id],
    queryFn: () => api.v1.get("/admin/v1/keys/{id}/places", { path: { id }, query: {} }),
    enabled: Boolean(id) && isStandardKey,
  });

  const callersQuery = useQuery({
    queryKey: ["key-callers", id],
    queryFn: () => api.v1.get("/admin/v1/keys/{id}/callers", { path: { id } }),
    enabled: Boolean(id) && isStandardKey,
  });

  const clientsQuery = useQuery({
    queryKey: ["key-clients", id],
    queryFn: () => api.v1.get("/admin/v1/keys/{id}/clients", { path: { id } }),
    enabled: Boolean(id) && isStandardKey && exposeClientAddresses,
  });

  const incidentsQuery = useQuery({
    queryKey: ["key-incidents", id],
    queryFn: () =>
      api.v1.get("/admin/v1/incidents", {
        query: { key: id, limit: 20 },
      }),
    enabled: Boolean(id),
  });

  const rotationsQuery = useQuery({
    queryKey: ["key-rotations", id],
    queryFn: () => api.v1.get("/admin/v1/keys/{id}/rotations", { path: { id } }),
    enabled: Boolean(id) && isStandardKey,
  });

  const incidents = incidentsQuery.data?.incidents ?? [];
  const suspectIncidents = useMemo(
    () =>
      exposeClientAddresses
        ? incidents.filter((inc) => inc.resolution !== "false_positive")
        : [],
    [exposeClientAddresses, incidents],
  );

  const incidentDetailQueries = useQueries({
    queries: suspectIncidents.slice(0, 10).map((inc) => ({
      queryKey: ["incident", inc.id],
      queryFn: () => api.v1.get("/admin/v1/incidents/{id}", { path: { id: inc.id } }),
      enabled: exposeClientAddresses && isStandardKey,
    })),
  });

  const suspectNetworks = useMemo(() => {
    const set = new Set<string>();
    for (const q of incidentDetailQueries) {
      for (const d of q.data?.detections ?? []) {
        if (d.evidence.network) set.add(d.evidence.network);
        if (d.evidence.address) set.add(d.evidence.address);
      }
    }
    return set;
  }, [incidentDetailQueries]);

  const keyData = keyQuery.data;
  const upstream = useMemo(
    () =>
      keyData?.upstream_id
        ? upstreamsQuery.data?.upstreams.find((u) => u.id === keyData.upstream_id)
        : undefined,
    [keyData, upstreamsQuery.data],
  );
  const metered = !upstream || upstream.profile !== "generic";

  const openIncident = useMemo(
    () => incidents.find((inc) => inc.state !== "resolved"),
    [incidents],
  );

  const invalidateKeyData = (updatedKey?: Key) => {
    if (updatedKey) {
      queryClient.setQueryData<Key>(["key", id], (prev) =>
        updatedKey.spend
          ? updatedKey
          : prev?.spend
            ? { ...updatedKey, spend: prev.spend }
            : updatedKey,
      );
    }
    void queryClient.invalidateQueries({ queryKey: ["key", id] });
    void queryClient.invalidateQueries({ queryKey: ["keys"] });
    void queryClient.invalidateQueries({ queryKey: ["key-rotations", id] });
    void queryClient.invalidateQueries({ queryKey: ["key-incidents", id] });
    void queryClient.invalidateQueries({ queryKey: ["exposure"] });
  };

  const handleRotated = (rotated: RotatedKey) => {
    const prevText = rotated.previous_valid_until
      ? `The previous secret keeps working until ${formatDateTime(rotated.previous_valid_until)} so applications can roll over.`
      : "The previous secret stopped working immediately.";
    const disabledNote =
      rotated.key.status === "disabled"
        ? " This key is currently disabled; enable it before using the new secret."
        : "";

    rotatedModal.present({
      title: `Rotated secret for ${rotated.key.name || rotated.key.id}`,
      description: `${prevText}${disabledNote} Copy this new virtual key now — kman stores only its hash.`,
      secret: rotated.secret,
      snippets: upstream?.base_url
        ? buildKeySnippets({
            secret: rotated.secret,
            baseURL: upstream.base_url,
            sdkEnv: rotated.sdk_env ?? upstream.sdk_env,
            profile: upstream.profile,
          })
        : undefined,
    });

    invalidateKeyData(rotated.key);
  };

  if (keyQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Link
          to="/keys"
          className="inline-flex items-center gap-1.5 text-sm text-[var(--muted-fg)] hover:text-[var(--fg)]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Virtual Keys
        </Link>
        <Card>
          <CardContent className="py-10 text-center text-sm text-[var(--muted-fg)]">
            Loading virtual key…
          </CardContent>
        </Card>
      </div>
    );
  }

  if (keyQuery.isError || !keyData) {
    return (
      <div className="space-y-4">
        <Link
          to="/keys"
          className="inline-flex items-center gap-1.5 text-sm text-[var(--muted-fg)] hover:text-[var(--fg)]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Virtual Keys
        </Link>
        <Alert variant="danger">
          Could not load virtual key <code>{id}</code>.
        </Alert>
      </div>
    );
  }

  if (keyData.kind === "canary") {
    return (
      <div className="space-y-4">
        <Link
          to="/keys"
          className="inline-flex items-center gap-1.5 text-sm text-[var(--muted-fg)] hover:text-[var(--fg)]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Virtual Keys
        </Link>
        <Card>
          <CardHeader>
            <CardTitle>{keyData.name || keyData.id}</CardTitle>
            <CardDescription>This key is a canary leak-trap.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-[var(--muted-fg)]">
              Canary keys carry no upstream credential and are managed in Canary Keys.
            </p>
            <Button asChild>
              <Link to="/canaries">Open Canary Keys</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const risks = computeKeyRisks(keyData, metered);
  const canEdit = keyData.status !== "revoked";

  return (
    <div className="space-y-6">
      <div>
        <Link
          to="/keys"
          className="inline-flex items-center gap-1.5 text-sm text-[var(--muted-fg)] hover:text-[var(--fg)]"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Virtual Keys
        </Link>
      </div>

      {/* Header + Lifecycle Actions */}
      <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight" data-testid="key-detail-heading">
              {keyData.name || keyData.id}
            </h1>
            <KeyStatusBadge status={keyData.status} expired={keyData.expired} />
            <KeyRiskBadges risks={risks} />
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--muted-fg)]">
            <span className="font-mono">ID: {keyData.id}</span>
            <span>
              Upstream:{" "}
              {keyData.upstream ? (
                <Link to="/upstreams" className="font-medium text-[var(--accent)] hover:underline">
                  {keyData.upstream}
                </Link>
              ) : (
                "Deleted upstream"
              )}
              {keyData.credential ? ` (${keyData.credential})` : ""}
            </span>
            <span>
              {keyData.last_seen
                ? `Last seen ${formatDateTime(keyData.last_seen.at)}${
                    keyData.last_seen.client ? ` via ${keyData.last_seen.client}` : ""
                  }`
                : "Never used"}
            </span>
            <Link
              to={`/feed?key=${encodeURIComponent(keyData.id)}`}
              className="font-medium text-[var(--accent)] hover:underline"
              data-testid="key-live-traffic-link"
            >
              Live traffic for this key →
            </Link>
          </div>

          {(keyData.note || (keyData.tags?.length ?? 0) > 0) && (
            <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
              {keyData.tags.map((tag) => (
                <Badge key={tag} variant="neutral">
                  {tag}
                </Badge>
              ))}
              {keyData.note && (
                <span className="text-[var(--muted-fg)]" data-testid="key-detail-note">
                  {keyData.note}
                </span>
              )}
            </div>
          )}
        </div>

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2 xl:shrink-0 xl:flex-nowrap">
            <Button asChild variant="outline" size="sm" data-testid="key-action-policy">
              <Link to="#policy">Edit policy</Link>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setEditOpen(true)}
              data-testid="key-action-edit"
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              Edit metadata
            </Button>

            {keyData.status === "disabled" ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setEnableOpen(true)}
                data-testid="key-action-enable"
              >
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--ok)]" aria-hidden="true" />
                Enable
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setDisableOpen(true)}
                data-testid="key-action-disable"
              >
                <PauseCircle className="h-3.5 w-3.5 text-[var(--warn)]" aria-hidden="true" />
                Disable
              </Button>
            )}

            <Button
              variant="secondary"
              size="sm"
              onClick={() => setRotateOpen(true)}
              data-testid="key-action-rotate"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Rotate secret
            </Button>

            <Button
              variant="outline"
              className="border-[var(--danger)]/50 text-[var(--danger)] hover:bg-[var(--danger-bg)]"
              size="sm"
              onClick={() => setRevokeOpen(true)}
              data-testid="key-action-revoke"
            >
              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
              Revoke
            </Button>
          </div>
        )}
      </div>

      {openIncident && (
        <Alert
          variant={openIncident.severity === "critical" || openIncident.severity === "high" ? "danger" : "warn"}
          className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
          data-testid="key-open-incident-banner"
        >
          <div className="flex items-start gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="text-xs space-y-0.5">
              <p className="font-semibold">
                {sentence(openIncident.severity)}-severity incident #{openIncident.id} is{" "}
                {openIncident.state === "acknowledged" ? "acknowledged, not resolved" : "open"}
              </p>
              <p>
                Triggered by {rulesText(openIncident.rules)} ({openIncident.detection_count}{" "}
                detection{openIncident.detection_count === 1 ? "" : "s"}).
              </p>
            </div>
          </div>
          <Button asChild size="sm" variant="outline">
            <Link to={`/incidents/${openIncident.id}`}>Inspect incident #{openIncident.id}</Link>
          </Button>
        </Alert>
      )}

      {/* Who and where first: callers, clients, places, incidents, rotations */}
      <KeyTrafficTabs
        callers={callersQuery.data}
        clients={clientsQuery.data}
        places={placesQuery.data}
        incidents={incidents}
        rotations={rotationsQuery.data}
        exposeClientAddresses={exposeClientAddresses}
      />

      {/* Spend & Expiry Gauges */}
      <KeyGauges keyData={keyData} metered={metered} />

      {/* Spend & Request Recharts */}
      <KeyUsageCharts keyId={keyData.id} />

      {/* Policy last: change it after seeing who uses the key (7-day preview inside) */}
      <PolicyEditor
        keyData={keyData}
        metered={metered}
        places={placesQuery.data}
        clients={clientsQuery.data}
        suspectNetworks={suspectNetworks}
        exposeClientAddresses={exposeClientAddresses}
        geoip={placesQuery.data?.geoip ?? callersQuery.data?.geoip}
        onSaved={(updated) => invalidateKeyData(updated)}
        onReloadRequested={async () => {
          const res = await keyQuery.refetch();
          return res.data;
        }}
      />

      {/* Lifecycle Dialogs */}
      <EditKeyMetadataDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        keyData={keyData}
        settings={settingsQuery.data}
        onUpdated={(updated) => invalidateKeyData(updated)}
      />

      <DisableKeyDialog
        open={disableOpen}
        onOpenChange={setDisableOpen}
        keyData={keyData}
        openIncidentId={openIncident?.id}
        onDone={(updated) => invalidateKeyData(updated)}
      />

      <EnableKeyDialog
        open={enableOpen}
        onOpenChange={setEnableOpen}
        keyData={keyData}
        onDone={(updated) => invalidateKeyData(updated)}
      />

      <RotateKeyDialog
        open={rotateOpen}
        onOpenChange={setRotateOpen}
        keyData={keyData}
        openIncidentId={openIncident?.id}
        onRotated={handleRotated}
      />

      <RevokeKeyDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        keyData={keyData}
        openIncidentId={openIncident?.id}
        onDone={(updated) => invalidateKeyData(updated)}
      />

      <ShowOnceSecretModal
        secret={rotatedModal.value?.secret ?? null}
        onClear={rotatedModal.clear}
        title={rotatedModal.value?.title ?? "New virtual key secret"}
        description={rotatedModal.value?.description}
        secretLabel="Virtual key"
        snippets={rotatedModal.value?.snippets}
      />
    </div>
  );
}
