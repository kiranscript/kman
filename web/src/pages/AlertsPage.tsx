import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Bell, CheckCircle2, Globe, Plus, Send, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { ApiError } from "../api/client.ts";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { ShowOnceSecretModal } from "../components/ShowOnceSecretModal.tsx";
import { sanitizeUntrustedText } from "../components/overview/overviewLogic.ts";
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
import { useShowOnceSecret } from "../hooks/useShowOnceSecret.ts";
import {
  ALERT_SEVERITIES,
  channelKindLabel,
  formatTimestamp,
  severityBadgeVariant,
  validateChannelName,
  validateChannelURL,
  type AlertSeverity,
  type ChannelKind,
} from "./alertsHelpers.ts";

type Channel = components["schemas"]["Channel"];
type CreatedChannel = components["schemas"]["CreatedChannel"];
type ChannelTestResult = components["schemas"]["ChannelTestResult"];

interface RevealedWebhookSecret {
  channelName: string;
  host: string;
  secret: string;
}

interface ChannelTestFeedback {
  ok: boolean;
  error?: string;
}

export function AlertsPage() {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();

  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ChannelKind>("webhook");
  const [url, setUrl] = useState("");
  const [minSeverity, setMinSeverity] = useState<AlertSeverity>("medium");
  const [lifecycleAlerts, setLifecycleAlerts] = useState(true);
  const [nameError, setNameError] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [testingIds, setTestingIds] = useState<Record<string, boolean>>({});
  const [testFeedback, setTestFeedback] = useState<Record<string, ChannelTestFeedback>>({});
  const [removingChannel, setRemovingChannel] = useState<Channel | null>(null);
  const [removeConfirmName, setRemoveConfirmName] = useState("");
  const [removeError, setRemoveError] = useState<string | null>(null);

  const signingSecretModal = useShowOnceSecret<RevealedWebhookSecret>(null);

  const channelsQuery = useQuery({
    queryKey: ["channels"],
    queryFn: () => api.v1.get("/admin/v1/channels"),
  });

  useEffect(() => {
    const clearSecrets = () => {
      setUrl("");
    };
    window.addEventListener("pagehide", clearSecrets);
    window.addEventListener("beforeunload", clearSecrets);
    return () => {
      window.removeEventListener("pagehide", clearSecrets);
      window.removeEventListener("beforeunload", clearSecrets);
    };
  }, []);

  const openAddDialog = () => {
    setName("");
    setKind("webhook");
    setUrl("");
    setMinSeverity("medium");
    setLifecycleAlerts(true);
    setNameError(null);
    setUrlError(null);
    setFormError(null);
    setAddOpen(true);
  };

  const closeAddDialog = () => {
    setUrl("");
    setNameError(null);
    setUrlError(null);
    setFormError(null);
    setAddOpen(false);
  };

  const addMutation = useMutation({
    mutationFn: (body: components["schemas"]["AddChannelRequest"]) =>
      api.v1.post("/admin/v1/channels", { body }),
    onSuccess: async (created: CreatedChannel) => {
      setUrl("");
      setAddOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["channels"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      if (created.signing_secret) {
        signingSecretModal.present({
          channelName: created.channel.name,
          host: created.channel.host,
          secret: created.signing_secret,
        });
        setStatusMessage(
          `Signed webhook channel "${sanitizeUntrustedText(created.channel.name)}" created.`,
        );
      } else {
        setStatusMessage(
          `Slack channel "${sanitizeUntrustedText(created.channel.name)}" created.`,
        );
      }
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : "Could not add alert channel.");
    },
  });

  const testMutation = useMutation({
    mutationFn: (channelId: string) =>
      api.v1.post("/admin/v1/channels/{ref}/test", {
        path: { ref: channelId },
      }),
    onMutate: (channelId: string) => {
      setTestingIds((prev) => ({ ...prev, [channelId]: true }));
    },
    onSuccess: async (res: ChannelTestResult, channelId: string) => {
      setTestFeedback((prev) => ({
        ...prev,
        [channelId]: { ok: res.ok, error: res.error },
      }));
      await queryClient.invalidateQueries({ queryKey: ["channels"] });
    },
    onError: (err, channelId) => {
      setTestFeedback((prev) => ({
        ...prev,
        [channelId]: {
          ok: false,
          error: err instanceof ApiError ? err.message : "Test request failed.",
        },
      }));
    },
    onSettled: (_data, _err, channelId) => {
      setTestingIds((prev) => {
        const next = { ...prev };
        delete next[channelId];
        return next;
      });
    },
  });

  const openRemoveDialog = (channel: Channel) => {
    setRemovingChannel(channel);
    setRemoveConfirmName("");
    setRemoveError(null);
  };

  const closeRemoveDialog = () => {
    setRemovingChannel(null);
    setRemoveConfirmName("");
    setRemoveError(null);
  };

  const removeMutation = useMutation({
    mutationFn: (channelId: string) =>
      api.v1.del("/admin/v1/channels/{ref}", {
        path: { ref: channelId },
      }),
    onSuccess: async (removed: Channel) => {
      setTestFeedback((prev) => {
        const next = { ...prev };
        delete next[removed.id];
        return next;
      });
      closeRemoveDialog();
      setStatusMessage(
        `Channel "${sanitizeUntrustedText(removed.name)}" removed and its sealed address wiped.`,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["channels"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
    },
    onError: (err) => {
      setRemoveError(err instanceof ApiError ? err.message : "Could not remove alert channel.");
    },
  });

  const handleRemoveSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!removingChannel || removeConfirmName !== removingChannel.name) {
      return;
    }
    setRemoveError(null);
    removeMutation.mutate(removingChannel.id);
  };

  const handleAddSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedURL = url.trim();
    const nextNameError = validateChannelName(trimmedName);
    const nextURLError = validateChannelURL(trimmedURL);
    setNameError(nextNameError);
    setUrlError(nextURLError);
    if (nextNameError || nextURLError) {
      return;
    }
    addMutation.mutate({
      name: trimmedName,
      kind,
      url: trimmedURL,
      min_severity: minSeverity,
      lifecycle_alerts: lifecycleAlerts,
    });
  };

  const channels: Channel[] = channelsQuery.data?.channels ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight">Alert Channels</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Configure Slack or signed-webhook alert destinations, test delivery, and monitor outbox
            status. Full destination URLs and signing secrets are sealed and never shown again.
          </p>
        </div>
        <Button type="button" onClick={openAddDialog}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>Add alert channel</span>
        </Button>
      </div>

      {statusMessage && (
        <Alert variant="success" className="flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{statusMessage}</span>
        </Alert>
      )}

      {channelsQuery.isLoading ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-[var(--muted-fg)]">
            Loading alert channels…
          </CardContent>
        </Card>
      ) : channelsQuery.isError ? (
        <Alert variant="danger">
          {channelsQuery.error instanceof Error
            ? channelsQuery.error.message
            : "Could not load alert channels."}
        </Alert>
      ) : channels.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Bell className="h-5 w-5 text-[var(--muted-fg)]" aria-hidden="true" />
              <span>No alert channels configured</span>
            </CardTitle>
            <CardDescription>
              Leak detections and spend warnings remain visible in the dashboard until you add a
              Slack incoming webhook or signed HTTP webhook channel.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <ul className="space-y-4">
          {channels.map((channel) => {
            const pending = channel.pending ?? 0;
            const delivered = channel.delivered ?? 0;
            const failed = channel.failed ?? 0;
            const isTesting = Boolean(testingIds[channel.id]);
            const feedback = testFeedback[channel.id];
            return (
              <li key={channel.id}>
                <Card data-testid={`channel-card-${channel.name}`}>
                  <CardHeader className="pb-2">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-lg">
                            <bdi>{sanitizeUntrustedText(channel.name)}</bdi>
                          </CardTitle>
                          <Badge variant="neutral">{channelKindLabel(channel.kind)}</Badge>
                          <Badge variant={severityBadgeVariant(channel.min_severity)}>
                            Min severity: {channel.min_severity}
                          </Badge>
                          <Badge variant={channel.lifecycle_alerts ? "accent" : "neutral"}>
                            {channel.lifecycle_alerts
                              ? "Lifecycle alerts on"
                              : "Security alerts only"}
                          </Badge>
                        </div>
                        <CardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                          <span className="inline-flex items-center gap-1 font-mono text-[var(--fg)]">
                            <Globe className="h-3.5 w-3.5 text-[var(--muted-fg)]" aria-hidden="true" />
                            <span>{sanitizeUntrustedText(channel.host)}</span>
                          </span>
                          <span>Destination path &amp; secret masked</span>
                          <span>Added {formatTimestamp(channel.created_at)}</span>
                        </CardDescription>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isTesting}
                          onClick={() => testMutation.mutate(channel.id)}
                        >
                          <Send className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{isTesting ? "Sending test…" : "Send test alert"}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => openRemoveDialog(channel)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-[var(--danger)]" aria-hidden="true" />
                          <span>Remove</span>
                        </Button>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <Badge variant={pending > 0 ? "warn" : "neutral"}>
                        Pending: {pending}
                      </Badge>
                      <Badge variant={delivered > 0 ? "success" : "neutral"}>
                        Delivered: {delivered}
                      </Badge>
                      <Badge variant={failed > 0 ? "danger" : "neutral"}>
                        Failed: {failed}
                      </Badge>
                    </div>
                    {feedback && (
                      <Alert
                        variant={feedback.ok ? "success" : "danger"}
                        className="text-xs flex items-start gap-2"
                        data-testid={`channel-test-result-${channel.name}`}
                      >
                        {feedback.ok ? (
                          <>
                            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                            <span>
                              Test alert delivered to{" "}
                              <bdi>{sanitizeUntrustedText(channel.name)}</bdi>.
                            </span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                            <span>
                              Test alert failed:{" "}
                              {sanitizeUntrustedText(feedback.error || "delivery failed")}
                            </span>
                          </>
                        )}
                      </Alert>
                    )}
                    {channel.last_error && (
                      <Alert variant="danger" className="text-xs flex items-start gap-2">
                        <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                        <span>
                          Latest delivery error: {sanitizeUntrustedText(channel.last_error)}
                        </span>
                      </Alert>
                    )}
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog
        open={addOpen}
        onOpenChange={(open) => {
          if (!open && !reauthOpen && !stepUpOpen) closeAddDialog();
        }}
      >
        <DialogContent
          data-testid="add-channel-dialog"
          onInteractOutside={(e) => {
            if (stepUpOpen || reauthOpen) e.preventDefault();
          }}
          onEscapeKeyDown={(e) => {
            if (stepUpOpen || reauthOpen) e.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add alert channel</DialogTitle>
            <DialogDescription>
              kman seals the full destination URL with AES-GCM and displays only its host. For
              signed webhooks, a one-time HMAC signing secret is generated.
            </DialogDescription>
          </DialogHeader>

          <form noValidate onSubmit={handleAddSubmit} className="mt-4 space-y-4">
            {formError && <Alert variant="danger">{formError}</Alert>}

            <div className="space-y-1.5">
              <Label htmlFor="channel-kind">Channel kind</Label>
              <Select
                value={kind}
                onValueChange={(next) => setKind(next as ChannelKind)}
              >
                <SelectTrigger id="channel-kind" aria-label="Channel kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="webhook">Signed webhook (HTTP POST + HMAC)</SelectItem>
                  <SelectItem value="slack">Slack incoming webhook</SelectItem>
                </SelectContent>
              </Select>
              {kind === "webhook" && (
                <p className="text-xs text-[var(--muted-fg)]">
                  kman signs each request with <code>X-Kman-Signature: v1=…</code> using a
                  one-time <code>kmwhsec_…</code> secret shown after creation.
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="channel-name">Channel name</Label>
              <Input
                id="channel-name"
                placeholder="sec-alerts"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (nameError) setNameError(null);
                }}
              />
              {nameError && <p className="text-xs text-[var(--danger)]">{nameError}</p>}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="channel-url">Destination URL</Label>
              <Input
                id="channel-url"
                type="url"
                autoComplete="off"
                placeholder={
                  kind === "slack"
                    ? "https://hooks.slack.com/services/..."
                    : "https://alerts.example.com/kman"
                }
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (urlError) setUrlError(null);
                }}
              />
              <p className="text-xs text-[var(--muted-fg)]">
                Must use <code>https://</code> (or <code>http://</code> only for localhost /
                loopback). Credentials in URL userinfo are not allowed.
              </p>
              {urlError && <p className="text-xs text-[var(--danger)]">{urlError}</p>}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="channel-min-severity">Minimum severity</Label>
              <Select
                value={minSeverity}
                onValueChange={(next) => setMinSeverity(next as AlertSeverity)}
              >
                <SelectTrigger id="channel-min-severity" aria-label="Minimum severity">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ALERT_SEVERITIES.map((sev) => (
                    <SelectItem key={sev} value={sev}>
                      {sev}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-start gap-2 pt-1">
              <Checkbox
                id="channel-lifecycle"
                checked={lifecycleAlerts}
                onCheckedChange={(checked) => setLifecycleAlerts(checked === true)}
              />
              <Label
                htmlFor="channel-lifecycle"
                className="text-sm font-normal leading-snug cursor-pointer"
              >
                Lifecycle alerts (also deliver spend warnings, expiry notices, and key lifecycle
                events)
              </Label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={closeAddDialog}>
                Cancel
              </Button>
              <Button type="submit" disabled={addMutation.isPending}>
                {addMutation.isPending ? "Creating…" : "Create channel"}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={removingChannel !== null}
        onOpenChange={(open) => {
          if (!open && !reauthOpen && !stepUpOpen) closeRemoveDialog();
        }}
      >
        <DialogContent
          data-testid="remove-channel-dialog"
          onInteractOutside={(e) => {
            if (stepUpOpen || reauthOpen) e.preventDefault();
          }}
          onEscapeKeyDown={(e) => {
            if (stepUpOpen || reauthOpen) e.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              Remove alert channel{" "}
              {removingChannel ? sanitizeUntrustedText(removingChannel.name) : ""}?
            </DialogTitle>
            <DialogDescription>
              kman sends a final goodbye alert to this channel before removing it, wipes its sealed
              URL and signing secret, and drops any pending outbox items.
            </DialogDescription>
          </DialogHeader>

          {removingChannel && (
            <form noValidate onSubmit={handleRemoveSubmit} className="mt-4 space-y-4">
              {removeError && <Alert variant="danger">{removeError}</Alert>}

              <Alert variant="warn" className="text-xs flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5" aria-hidden="true" />
                <span>
                  A goodbye alert naming the operator and client address will be sent to{" "}
                  <span className="font-mono">
                    {sanitizeUntrustedText(removingChannel.host)}
                  </span>{" "}
                  (best-effort; unreachable channels are still removed after timeout).
                </span>
              </Alert>

              <div className="space-y-1.5">
                <Label htmlFor="remove-channel-confirm">
                  Type <code>{sanitizeUntrustedText(removingChannel.name)}</code> to confirm
                </Label>
                <Input
                  id="remove-channel-confirm"
                  autoComplete="off"
                  value={removeConfirmName}
                  onChange={(e) => setRemoveConfirmName(e.target.value)}
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" onClick={closeRemoveDialog}>
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="danger"
                  disabled={
                    removeMutation.isPending || removeConfirmName !== removingChannel.name
                  }
                >
                  {removeMutation.isPending ? "Removing…" : "Remove channel"}
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <ShowOnceSecretModal
        secret={signingSecretModal.value?.secret ?? null}
        onClear={signingSecretModal.clear}
        title={
          signingSecretModal.value
            ? `Webhook signing secret: ${sanitizeUntrustedText(signingSecretModal.value.channelName)}`
            : ""
        }
        description="Use this HMAC-SHA256 secret to verify X-Kman-Signature headers on webhook deliveries. It is shown only this once."
        secretLabel="Signing secret"
        extraNotes={
          signingSecretModal.value
            ? [
                {
                  label: "Channel",
                  value: sanitizeUntrustedText(signingSecretModal.value.channelName),
                },
                {
                  label: "Destination host",
                  value: sanitizeUntrustedText(signingSecretModal.value.host),
                },
                {
                  label: "Signature formula",
                  value: "v1=hmac_sha256(secret, X-Kman-Timestamp + '.' + raw_body)",
                },
              ]
            : undefined
        }
      />
    </div>
  );
}
