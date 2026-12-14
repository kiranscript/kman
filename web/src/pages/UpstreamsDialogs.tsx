import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { sanitizeUntrustedText } from "../components/overview/overviewLogic.ts";
import { Alert } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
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
import {
  describeAuth,
  formatProviderURL,
  formatSyncFieldLabel,
  hasTargetRedirectRisk,
  isValidIdentifierName,
  parseMultiplierToPPM,
  parsePathAllowlist,
  ppmToMultiplierInput,
  UPSTREAM_PROFILES,
  validateCredentialInput,
  validateUpstreamDraft,
  type AuthConfig,
  type Preset,
  type Upstream,
  type UpstreamChange,
  type UpstreamDraft,
  type UpstreamDraftErrors,
  type UpstreamProfile,
  type UpstreamSyncPlan,
} from "./upstreamsHelpers.ts";

function UpstreamSpecFields({
  idPrefix,
  draft,
  errors,
  onChange,
}: {
  idPrefix: string;
  draft: UpstreamDraft;
  errors: UpstreamDraftErrors;
  onChange: (updater: (prev: UpstreamDraft) => UpstreamDraft) => void;
}) {
  const handleProfileChange = (nextProfile: UpstreamProfile) => {
    onChange((prev) => {
      let nextHeader = prev.authHeader;
      if (nextProfile === "anthropic" && prev.authHeader === DEFAULT_BEARER) {
        nextHeader = DEFAULT_ANTHROPIC_HEADER;
      } else if (nextProfile !== "anthropic" && prev.authHeader === DEFAULT_ANTHROPIC_HEADER) {
        nextHeader = DEFAULT_BEARER;
      }
      return {
        ...prev,
        profile: nextProfile,
        injectUsage: nextProfile === "openai" ? prev.injectUsage : false,
        authHeader: nextHeader,
      };
    });
  };

  const handleTLSToggle = (checked: boolean) => {
    onChange((prev) => {
      let nextPort = prev.port;
      if (checked && prev.port === "80") nextPort = "443";
      if (!checked && prev.port === "443") nextPort = "80";
      return {
        ...prev,
        tls: checked,
        port: nextPort,
        serverName: checked ? prev.serverName : "",
      };
    });
  };

  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-name`}>Upstream name</Label>
          <Input
            id={`${idPrefix}-name`}
            placeholder="local-vllm"
            value={draft.name}
            onChange={(e) => onChange((prev) => ({ ...prev, name: e.target.value }))}
          />
          {errors.name && <p className="text-xs text-[var(--danger)]">{errors.name}</p>}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-profile`}>Profile</Label>
          <Select
            value={draft.profile}
            onValueChange={(val) => handleProfileChange(val as UpstreamProfile)}
          >
            <SelectTrigger id={`${idPrefix}-profile`} aria-label="Profile">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {UPSTREAM_PROFILES.map((p) => (
                <SelectItem key={p} value={p}>
                  {p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-host`}>Host</Label>
          <Input
            id={`${idPrefix}-host`}
            placeholder="api.example.com or 127.0.0.1"
            value={draft.host}
            onChange={(e) => onChange((prev) => ({ ...prev, host: e.target.value }))}
          />
          {errors.host && <p className="text-xs text-[var(--danger)]">{errors.host}</p>}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-port`}>Port</Label>
          <Input
            id={`${idPrefix}-port`}
            inputMode="numeric"
            value={draft.port}
            onChange={(e) => onChange((prev) => ({ ...prev, port: e.target.value }))}
          />
          {errors.port && <p className="text-xs text-[var(--danger)]">{errors.port}</p>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-2">
          <Checkbox
            id={`${idPrefix}-tls`}
            checked={draft.tls}
            onCheckedChange={(c) => handleTLSToggle(c === true)}
          />
          <Label htmlFor={`${idPrefix}-tls`} className="font-normal cursor-pointer">
            Use TLS (HTTPS)
          </Label>
        </div>

        {draft.profile === "openai" && (
          <div className="flex items-center gap-2">
            <Checkbox
              id={`${idPrefix}-inject-usage`}
              checked={draft.injectUsage}
              onCheckedChange={(c) =>
                onChange((prev) => ({ ...prev, injectUsage: c === true }))
              }
            />
            <Label htmlFor={`${idPrefix}-inject-usage`} className="font-normal cursor-pointer">
              Inject stream usage
            </Label>
          </div>
        )}
      </div>

      {draft.tls && (
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-sni`}>TLS server name (optional)</Label>
          <Input
            id={`${idPrefix}-sni`}
            placeholder="Defaults to host"
            value={draft.serverName}
            onChange={(e) => onChange((prev) => ({ ...prev, serverName: e.target.value }))}
          />
          {errors.serverName && (
            <p className="text-xs text-[var(--danger)]">{errors.serverName}</p>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-paths`}>
          Path allowlist (one <code>METHOD /path</code> rule per line)
        </Label>
        <textarea
          id={`${idPrefix}-paths`}
          rows={3}
          className="w-full rounded-md border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-xs font-mono text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
          value={draft.pathsText}
          onChange={(e) => onChange((prev) => ({ ...prev, pathsText: e.target.value }))}
        />
        {errors.pathsText && <p className="text-xs text-[var(--danger)]">{errors.pathsText}</p>}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-auth-style`}>Auth style</Label>
          <Select
            value={draft.authStyle}
            onValueChange={(val) =>
              onChange((prev) => ({ ...prev, authStyle: val as "header" | "basic" }))
            }
          >
            <SelectTrigger id={`${idPrefix}-auth-style`} aria-label="Auth style">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="header">Header template</SelectItem>
              <SelectItem value="basic">HTTP Basic auth</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {draft.authStyle === "header" ? (
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-auth-header`}>Auth header template</Label>
            <Input
              id={`${idPrefix}-auth-header`}
              value={draft.authHeader}
              onChange={(e) => onChange((prev) => ({ ...prev, authHeader: e.target.value }))}
            />
            {errors.authHeader && (
              <p className="text-xs text-[var(--danger)]">{errors.authHeader}</p>
            )}
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-basic-user`}>Basic username (optional)</Label>
            <Input
              id={`${idPrefix}-basic-user`}
              placeholder="Leave blank if secret is user:password"
              value={draft.basicUsername}
              onChange={(e) => onChange((prev) => ({ ...prev, basicUsername: e.target.value }))}
            />
            {errors.basicUsername && (
              <p className="text-xs text-[var(--danger)]">{errors.basicUsername}</p>
            )}
          </div>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-sdk-env`}>SDK env (optional)</Label>
          <Input
            id={`${idPrefix}-sdk-env`}
            placeholder="OPENAI_API_KEY"
            value={draft.sdkEnv}
            onChange={(e) => onChange((prev) => ({ ...prev, sdkEnv: e.target.value }))}
          />
          {errors.sdkEnv && <p className="text-xs text-[var(--danger)]">{errors.sdkEnv}</p>}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-sdk-path`}>SDK base path (optional)</Label>
          <Input
            id={`${idPrefix}-sdk-path`}
            placeholder="/v1"
            value={draft.sdkBasePath}
            onChange={(e) => onChange((prev) => ({ ...prev, sdkBasePath: e.target.value }))}
          />
          {errors.sdkBasePath && (
            <p className="text-xs text-[var(--danger)]">{errors.sdkBasePath}</p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-multiplier`}>Price multiplier (1 = ×1)</Label>
          <Input
            id={`${idPrefix}-multiplier`}
            value={draft.multiplier}
            onChange={(e) => onChange((prev) => ({ ...prev, multiplier: e.target.value }))}
          />
          {errors.multiplier && (
            <p className="text-xs text-[var(--danger)]">{errors.multiplier}</p>
          )}
        </div>
      </div>
    </div>
  );
}

export interface CreateUpstreamDialogProps {
  open: boolean;
  presets: Preset[];
  onClose: () => void;
  onSuccess: (created: Upstream) => void;
}

const DEFAULT_BEARER = "Authorization: Bearer {key}";
const DEFAULT_ANTHROPIC_HEADER = "x-api-key: {key}";

export function CreateUpstreamDialog({
  open,
  presets,
  onClose,
  onSuccess,
}: CreateUpstreamDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();

  const [mode, setMode] = useState<"preset" | "custom">("preset");
  const [presetName, setPresetName] = useState("");
  const [presetNameAuto, setPresetNameAuto] = useState(true);

  const [draft, setDraft] = useState<UpstreamDraft>({
    name: "",
    profile: "generic",
    host: "",
    port: "443",
    tls: true,
    serverName: "",
    pathsText: "* /**",
    injectUsage: false,
    authStyle: "header",
    authHeader: DEFAULT_BEARER,
    basicUsername: "",
    sdkEnv: "",
    sdkBasePath: "",
    multiplier: "1",
  });

  const [addCredential, setAddCredential] = useState(false);
  const [credName, setCredName] = useState("");
  const [credSecret, setCredSecret] = useState("");
  const [fieldErrors, setFieldErrors] = useState<
    UpstreamDraftErrors & { credName?: string; credSecret?: string }
  >({});
  const [formError, setFormError] = useState<string | null>(null);

  const wasOpenRef = useRef(false);

  useEffect(() => {
    const clearSecrets = () => {
      setCredSecret("");
    };
    window.addEventListener("pagehide", clearSecrets);
    window.addEventListener("beforeunload", clearSecrets);
    return () => {
      window.removeEventListener("pagehide", clearSecrets);
      window.removeEventListener("beforeunload", clearSecrets);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      setCredSecret("");
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const initialPreset = presets[0]?.name ?? "";
    setMode(presets.length > 0 ? "preset" : "custom");
    setPresetName(initialPreset);
    setPresetNameAuto(true);
    setDraft({
      name: initialPreset,
      profile: "generic",
      host: "",
      port: "443",
      tls: true,
      serverName: "",
      pathsText: "* /**",
      injectUsage: false,
      authStyle: "header",
      authHeader: DEFAULT_BEARER,
      basicUsername: "",
      sdkEnv: "",
      sdkBasePath: "",
      multiplier: "1",
    });
    setAddCredential(false);
    setCredName("");
    setCredSecret("");
    setFieldErrors({});
    setFormError(null);
  }, [open, presets]);

  const selectedPreset = useMemo(
    () => presets.find((p) => p.name === presetName) ?? presets[0],
    [presets, presetName],
  );

  const effectiveAuth: Pick<AuthConfig, "style" | "basic_username"> =
    mode === "preset" && selectedPreset
      ? selectedPreset.auth
      : {
          style: draft.authStyle,
          basic_username:
            draft.authStyle === "basic" ? draft.basicUsername.trim() || undefined : undefined,
        };

  const createMutation = useMutation({
    mutationFn: (body: components["schemas"]["AddUpstreamRequest"]) =>
      api.v1.post("/admin/v1/upstreams", { body }),
    onSuccess: async (created: Upstream) => {
      setCredSecret("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(created);
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : "Could not create upstream.");
    },
  });

  const handleClose = () => {
    setCredSecret("");
    setFieldErrors({});
    setFormError(null);
    onClose();
  };

  const handleSelectMode = (nextMode: "preset" | "custom") => {
    setMode(nextMode);
    setFieldErrors({});
    setFormError(null);
    if (nextMode === "custom" && presetNameAuto) {
      setDraft((prev) => ({ ...prev, name: "" }));
    } else if (nextMode === "preset" && selectedPreset && !draft.name.trim()) {
      setPresetNameAuto(true);
      setDraft((prev) => ({ ...prev, name: selectedPreset.name }));
    }
  };

  const handlePresetChange = (nextPresetName: string) => {
    setPresetName(nextPresetName);
    setFormError(null);
    if (presetNameAuto) {
      setDraft((prev) => ({ ...prev, name: nextPresetName }));
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const errs: UpstreamDraftErrors & { credName?: string; credSecret?: string } = {};
    const mult = parseMultiplierToPPM(draft.multiplier);

    if (mode === "preset") {
      if (!selectedPreset) {
        setFormError("Select a preset or switch to Custom.");
        return;
      }
      const upstreamName = draft.name.trim() || selectedPreset.name;
      if (!isValidIdentifierName(upstreamName)) {
        errs.name =
          "Use 1 to 63 lowercase letters, digits, '.', '_' or '-', starting with a letter or digit.";
      }
      if (mult.error) {
        errs.multiplier = mult.error;
      }
    } else {
      Object.assign(errs, validateUpstreamDraft(draft, { requireName: true }));
    }

    if (addCredential) {
      const credErrs = validateCredentialInput(
        credName,
        credSecret,
        effectiveAuth,
        { requireName: false, requireSecret: true },
      );
      if (credErrs.name) errs.credName = credErrs.name;
      if (credErrs.secret) errs.credSecret = credErrs.secret;
    }

    setFieldErrors(errs);
    if (Object.keys(errs).length > 0 || mult.ppm === undefined) {
      return;
    }

    const credentialPayload = addCredential
      ? {
          name: credName.trim() || undefined,
          secret: credSecret,
        }
      : undefined;

    if (mode === "preset" && selectedPreset) {
      createMutation.mutate({
        preset: selectedPreset.name,
        name: draft.name.trim() || selectedPreset.name,
        price_multiplier_ppm: mult.ppm,
        ...(credentialPayload ? { credential: credentialPayload } : {}),
      });
      return;
    }

    const paths = parsePathAllowlist(draft.pathsText);
    const authPayload: AuthConfig =
      draft.authStyle === "header"
        ? { style: "header", header: draft.authHeader.trim() }
        : {
            style: "basic",
            ...(draft.basicUsername.trim()
              ? { basic_username: draft.basicUsername.trim() }
              : {}),
          };

    createMutation.mutate({
      name: draft.name.trim(),
      profile: draft.profile,
      host: draft.host.trim(),
      port: Number.parseInt(draft.port.trim(), 10),
      tls: draft.tls,
      ...(draft.tls && draft.serverName.trim()
        ? { server_name: draft.serverName.trim() }
        : {}),
      path_allowlist: paths,
      ...(draft.profile === "openai" ? { inject_usage: draft.injectUsage } : {}),
      auth: authPayload,
      ...(draft.sdkEnv.trim() ? { sdk_env: draft.sdkEnv.trim() } : {}),
      ...(draft.sdkBasePath.trim() ? { sdk_base_path: draft.sdkBasePath.trim() } : {}),
      price_multiplier_ppm: mult.ppm,
      ...(credentialPayload ? { credential: credentialPayload } : {}),
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) handleClose();
      }}
    >
      <DialogContent
        data-testid="create-upstream-dialog"
        className="w-[min(95vw,44rem)]"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Add upstream</DialogTitle>
          <DialogDescription>
            Start from a built-in provider preset or configure a custom upstream endpoint and
            allowlist.
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="mt-4 space-y-4">
          {formError && <Alert variant="danger">{formError}</Alert>}

          <div className="flex gap-2" role="group" aria-label="Upstream creation mode">
            <Button
              type="button"
              variant={mode === "preset" ? "primary" : "outline"}
              size="sm"
              disabled={presets.length === 0}
              onClick={() => handleSelectMode("preset")}
            >
              From preset
            </Button>
            <Button
              type="button"
              variant={mode === "custom" ? "primary" : "outline"}
              size="sm"
              onClick={() => handleSelectMode("custom")}
            >
              Custom
            </Button>
          </div>

          {mode === "preset" && selectedPreset ? (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="create-upstream-preset">Preset</Label>
                <Select value={selectedPreset.name} onValueChange={handlePresetChange}>
                  <SelectTrigger id="create-upstream-preset" aria-label="Preset">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {presets.map((p) => (
                      <SelectItem key={p.name} value={p.name}>
                        {p.title} ({p.name}) — v{p.version}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/50 p-3 text-xs space-y-1">
                <p className="font-medium text-[var(--fg)]">
                  Preset defaults: {selectedPreset.base_url} · profile {selectedPreset.profile}
                </p>
                <p className="text-[var(--muted-fg)]">
                  Auth: <code>{describeAuth(selectedPreset.auth)}</code> ·{" "}
                  {selectedPreset.path_allowlist.length} path allowlist rules
                  {selectedPreset.sdk_env ? ` · SDK env ${selectedPreset.sdk_env}` : ""}
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="create-upstream-name">Upstream name</Label>
                  <Input
                    id="create-upstream-name"
                    value={draft.name}
                    onChange={(e) => {
                      setPresetNameAuto(false);
                      setDraft((prev) => ({ ...prev, name: e.target.value }));
                    }}
                  />
                  {fieldErrors.name && (
                    <p className="text-xs text-[var(--danger)]">{fieldErrors.name}</p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="create-upstream-multiplier">Price multiplier (1 = ×1)</Label>
                  <Input
                    id="create-upstream-multiplier"
                    value={draft.multiplier}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, multiplier: e.target.value }))
                    }
                  />
                  {fieldErrors.multiplier && (
                    <p className="text-xs text-[var(--danger)]">{fieldErrors.multiplier}</p>
                  )}
                </div>
              </div>
            </>
          ) : (
            <UpstreamSpecFields
              idPrefix="create-upstream"
              draft={draft}
              errors={fieldErrors}
              onChange={setDraft}
            />
          )}

          <div className="rounded-lg border border-[var(--border)] p-3 space-y-3">
            <div className="flex items-center gap-2">
              <Checkbox
                id="create-upstream-add-cred"
                checked={addCredential}
                onCheckedChange={(checked) => setAddCredential(checked === true)}
              />
              <Label htmlFor="create-upstream-add-cred" className="font-medium cursor-pointer">
                Add initial credential now (optional)
              </Label>
            </div>

            {addCredential && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="create-upstream-cred-name">Credential name (optional)</Label>
                  <Input
                    id="create-upstream-cred-name"
                    placeholder={`Defaults to ${sanitizeUntrustedText(draft.name.trim() || "upstream name")}`}
                    value={credName}
                    onChange={(e) => setCredName(e.target.value)}
                  />
                  {fieldErrors.credName && (
                    <p className="text-xs text-[var(--danger)]">{fieldErrors.credName}</p>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="create-upstream-cred-secret">Credential secret</Label>
                  <Input
                    id="create-upstream-cred-secret"
                    type="password"
                    autoComplete="off"
                    placeholder={
                      effectiveAuth.style === "basic" && !effectiveAuth.basic_username
                        ? "user:password"
                        : "Provider secret…"
                    }
                    value={credSecret}
                    onChange={(e) => setCredSecret(e.target.value)}
                  />
                  {fieldErrors.credSecret && (
                    <p className="text-xs text-[var(--danger)]">{fieldErrors.credSecret}</p>
                  )}
                </div>
              </div>
            )}

            {mode === "custom" && !draft.tls && (
              <Alert variant="warn" className="text-xs flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5" aria-hidden="true" />
                <span>
                  Plain HTTP does not encrypt traffic to the upstream. Use TLS for any non-local
                  provider.
                </span>
              </Alert>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={handleClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={createMutation.isPending}>
              {createMutation.isPending ? "Creating…" : "Create upstream"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface EditUpstreamDialogProps {
  upstream: Upstream | null;
  onClose: () => void;
  onSuccess: (updated: Upstream) => void;
}

function upstreamToDraft(u: Upstream): UpstreamDraft {
  return {
    name: u.name,
    profile: (UPSTREAM_PROFILES.includes(u.profile as UpstreamProfile)
      ? u.profile
      : "generic") as UpstreamProfile,
    host: u.host,
    port: String(u.port),
    tls: u.tls,
    serverName: u.server_name ?? "",
    pathsText: u.path_allowlist.join("\n"),
    injectUsage: u.inject_usage,
    authStyle: u.auth.style === "basic" ? "basic" : "header",
    authHeader: u.auth.header || DEFAULT_BEARER,
    basicUsername: u.auth.basic_username ?? "",
    sdkEnv: u.sdk_env ?? "",
    sdkBasePath: u.sdk_base_path ?? "",
    multiplier: ppmToMultiplierInput(u.price_multiplier_ppm),
  };
}

export function EditUpstreamDialog({
  upstream,
  onClose,
  onSuccess,
}: EditUpstreamDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState<UpstreamDraft>(() =>
    upstream
      ? upstreamToDraft(upstream)
      : {
          name: "",
          profile: "generic",
          host: "",
          port: "443",
          tls: true,
          serverName: "",
          pathsText: "",
          injectUsage: false,
          authStyle: "header",
          authHeader: DEFAULT_BEARER,
          basicUsername: "",
          sdkEnv: "",
          sdkBasePath: "",
          multiplier: "1",
        },
  );
  const [fieldErrors, setFieldErrors] = useState<UpstreamDraftErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!upstream) return;
    setDraft(upstreamToDraft(upstream));
    setFieldErrors({});
    setFormError(null);
  }, [upstream]);

  const updateMutation = useMutation({
    mutationFn: ({
      ref,
      body,
    }: {
      ref: string;
      body: components["schemas"]["UpstreamUpdate"];
    }) => api.v1.patch("/admin/v1/upstreams/{ref}", { path: { ref }, body }),
    onSuccess: async (updated: Upstream) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["upstream-sync", updated.id] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(updated);
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : "Could not update upstream.");
    },
  });

  const redirectRisk = upstream ? hasTargetRedirectRisk(upstream, draft) : false;
  const previousProviderURL = upstream
    ? formatProviderURL(
        upstream.tls,
        upstream.host,
        upstream.port,
        upstream.sdk_base_path ?? "",
      )
    : "";
  const parsedPreviewPort = Number.parseInt(draft.port.trim(), 10);
  const nextProviderURL = upstream
    ? formatProviderURL(
        draft.tls,
        draft.host.trim() || upstream.host,
        Number.isFinite(parsedPreviewPort) &&
          parsedPreviewPort >= 1 &&
          parsedPreviewPort <= 65535
          ? parsedPreviewPort
          : upstream.port,
        draft.sdkBasePath.trim(),
      )
    : "";

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!upstream) return;
    setFormError(null);

    const errs = validateUpstreamDraft(draft, { requireName: true });
    setFieldErrors(errs);
    const mult = parseMultiplierToPPM(draft.multiplier);
    if (Object.keys(errs).length > 0 || mult.ppm === undefined) {
      return;
    }

    const authPayload: AuthConfig =
      draft.authStyle === "header"
        ? { style: "header", header: draft.authHeader.trim() }
        : {
            style: "basic",
            ...(draft.basicUsername.trim()
              ? { basic_username: draft.basicUsername.trim() }
              : {}),
          };

    updateMutation.mutate({
      ref: upstream.id,
      body: {
        name: draft.name.trim(),
        profile: draft.profile,
        host: draft.host.trim(),
        port: Number.parseInt(draft.port.trim(), 10),
        tls: draft.tls,
        server_name: draft.tls ? draft.serverName.trim() : "",
        path_allowlist: parsePathAllowlist(draft.pathsText),
        inject_usage: draft.profile === "openai" ? draft.injectUsage : false,
        auth: authPayload,
        sdk_env: draft.sdkEnv.trim(),
        sdk_base_path: draft.sdkBasePath.trim(),
        price_multiplier_ppm: mult.ppm,
      },
    });
  };

  return (
    <Dialog
      open={upstream !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) onClose();
      }}
    >
      <DialogContent
        data-testid="edit-upstream-dialog"
        className="w-[min(95vw,44rem)]"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Edit upstream {upstream ? sanitizeUntrustedText(upstream.name) : ""}
          </DialogTitle>
          <DialogDescription>
            Update upstream connection, path allowlist, authentication, or price multiplier. Saving
            requires step-up password confirmation.
          </DialogDescription>
        </DialogHeader>

        {upstream && (
          <form noValidate onSubmit={handleSubmit} className="mt-4 space-y-4">
            {formError && <Alert variant="danger">{formError}</Alert>}

            {redirectRisk && (
              <Alert
                variant="warn"
                data-testid="url-redirect-warning"
                className="text-xs flex items-start gap-2"
              >
                <AlertTriangle
                  className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="font-semibold">Destination change — URL redirect risk</p>
                  <p>
                    Changing host, port, TLS, server name, or base path redirects live proxy
                    requests and sends sealed provider credentials for this upstream to{" "}
                    <code className="font-mono">{sanitizeUntrustedText(nextProviderURL)}</code>{" "}
                    instead of{" "}
                    <code className="font-mono">{sanitizeUntrustedText(previousProviderURL)}</code>.
                    Verify that you trust the target endpoint
                    {!draft.tls
                      ? " (TLS is disabled — credentials will be sent over plain HTTP!)"
                      : "."}
                  </p>
                </div>
              </Alert>
            )}

            <UpstreamSpecFields
              idPrefix="edit-upstream"
              draft={draft}
              errors={fieldErrors}
              onChange={setDraft}
            />

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={updateMutation.isPending}>
                {updateMutation.isPending ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export interface PresetSyncDialogProps {
  upstream: Upstream | null;
  onClose: () => void;
  onSuccess: (synced: Upstream) => void;
}

function SyncChangeRow({ change }: { change: UpstreamChange }) {
  const label = formatSyncFieldLabel(change.field);
  if (change.field === "path_allowlist" && !change.from && change.to) {
    return (
      <li className="rounded-lg border border-[var(--ok)]/40 bg-[var(--ok-bg)] px-3 py-2 text-xs space-y-0.5">
        <span className="font-medium text-[var(--fg)]">{label} (added)</span>
        <div className="font-mono text-[var(--ok)]">+ {sanitizeUntrustedText(change.to)}</div>
      </li>
    );
  }
  if (change.field === "path_allowlist" && change.from && !change.to) {
    return (
      <li className="rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-bg)] px-3 py-2 text-xs space-y-0.5">
        <span className="font-medium text-[var(--fg)]">{label} (removed)</span>
        <div className="font-mono text-[var(--danger)]">- {sanitizeUntrustedText(change.from)}</div>
      </li>
    );
  }
  return (
    <li className="rounded-lg border border-[var(--border)] bg-[var(--bg)] p-3 text-xs space-y-1.5">
      <div className="font-semibold text-[var(--fg)]">{label}</div>
      <div className="grid gap-1.5 sm:grid-cols-2">
        <div className="rounded border border-[var(--danger)]/30 bg-[var(--danger-bg)] px-2.5 py-1.5 font-mono text-[var(--danger)] break-all">
          - {change.from ? sanitizeUntrustedText(change.from) : "(unset)"}
        </div>
        <div className="rounded border border-[var(--ok)]/30 bg-[var(--ok-bg)] px-2.5 py-1.5 font-mono text-[var(--ok)] break-all">
          + {change.to ? sanitizeUntrustedText(change.to) : "(unset)"}
        </div>
      </div>
    </li>
  );
}

export function PresetSyncDialog({
  upstream,
  onClose,
  onSuccess,
}: PresetSyncDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();
  const [applyError, setApplyError] = useState<string | null>(null);

  useEffect(() => {
    setApplyError(null);
  }, [upstream]);

  const planQuery = useQuery({
    queryKey: ["upstream-sync", upstream?.id ?? ""],
    enabled: upstream !== null,
    staleTime: 0,
    queryFn: () =>
      api.v1.get("/admin/v1/upstreams/{ref}/sync", {
        path: { ref: upstream!.id },
      }),
  });

  const syncMutation = useMutation({
    mutationFn: (plan: UpstreamSyncPlan) =>
      api.v1.post("/admin/v1/upstreams/{ref}/sync", {
        path: { ref: upstream!.id },
        body: {
          to_version: plan.to_version,
          generation: plan.generation,
        },
      }),
    onSuccess: async (synced: Upstream) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["upstream-sync", synced.id] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(synced);
    },
    onError: (err) => {
      setApplyError(err instanceof ApiError ? err.message : "Could not apply preset sync.");
    },
  });

  const plan = planQuery.data;

  return (
    <Dialog
      open={upstream !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) onClose();
      }}
    >
      <DialogContent
        data-testid="preset-sync-dialog"
        className="w-[min(95vw,44rem)]"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Preset sync: {upstream ? sanitizeUntrustedText(upstream.name) : ""}
          </DialogTitle>
          <DialogDescription>
            Review changes between this upstream&apos;s current configuration and the built-in
            preset before applying. Applying requires step-up password confirmation.
          </DialogDescription>
        </DialogHeader>

        {upstream && (
          <div className="mt-4 space-y-4">
            {applyError && (
              <Alert variant="danger" className="space-y-2">
                <p>{applyError}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setApplyError(null);
                    void planQuery.refetch();
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Refresh sync plan</span>
                </Button>
              </Alert>
            )}

            {planQuery.isLoading || planQuery.isFetching ? (
              <p className="py-6 text-center text-sm text-[var(--muted-fg)]">
                Computing preset sync plan…
              </p>
            ) : planQuery.isError ? (
              <Alert variant="danger">
                {planQuery.error instanceof Error
                  ? planQuery.error.message
                  : "Could not load preset sync plan."}
              </Alert>
            ) : plan ? (
              <>
                <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/50 px-3.5 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Preset <strong>{sanitizeUntrustedText(plan.preset)}</strong>: v
                    {plan.from_version} → v{plan.to_version}
                  </span>
                  <span className="font-mono text-[var(--muted-fg)]">
                    Generation {plan.generation}
                  </span>
                </div>

                {plan.up_to_date ? (
                  <Alert variant="success" className="text-xs">
                    This upstream is already up to date with preset{" "}
                    <strong>{sanitizeUntrustedText(plan.preset)}</strong> v{plan.to_version}.
                  </Alert>
                ) : (
                  <>
                    <Alert variant="warn" className="text-xs flex items-start gap-2">
                      <AlertTriangle
                        className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5"
                        aria-hidden="true"
                      />
                      <span>
                        Syncing applies the preset changes below and overwrites any manual edits
                        to those fields. Upstream ID, name, price multiplier, and credentials stay
                        untouched.
                      </span>
                    </Alert>

                    {plan.changes.length === 0 ? (
                      <Alert variant="info" className="text-xs">
                        All fields already match preset v{plan.to_version}. Applying updates the
                        recorded preset version from v{plan.from_version} to v{plan.to_version}.
                      </Alert>
                    ) : (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-[var(--muted-fg)]">
                          Planned changes ({plan.changes.length})
                        </p>
                        <ul className="space-y-2" data-testid="preset-sync-diff-list">
                          {plan.changes.map((ch, idx) => (
                            <SyncChangeRow
                              key={`${ch.field}-${ch.from ?? ""}-${ch.to ?? ""}-${idx}`}
                              change={ch}
                            />
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                )}

                <div className="flex justify-end gap-2 pt-2">
                  <Button type="button" variant="outline" onClick={onClose}>
                    Close
                  </Button>
                  {!plan.up_to_date && (
                    <Button
                      type="button"
                      disabled={syncMutation.isPending}
                      onClick={() => {
                        setApplyError(null);
                        syncMutation.mutate(plan);
                      }}
                    >
                      {syncMutation.isPending ? "Applying sync…" : "Apply preset sync"}
                    </Button>
                  )}
                </div>
              </>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export interface RemoveUpstreamDialogProps {
  upstream: Upstream | null;
  dependentCount: number;
  onClose: () => void;
  onSuccess: (removed: Upstream) => void;
}

export function RemoveUpstreamDialog({
  upstream,
  dependentCount,
  onClose,
  onSuccess,
}: RemoveUpstreamDialogProps) {
  const { api, reauthOpen, stepUpOpen } = useAuth();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [upstream]);

  const removeMutation = useMutation({
    mutationFn: (ref: string) =>
      api.v1.del("/admin/v1/upstreams/{ref}", { path: { ref } }),
    onSuccess: async (removed: Upstream) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["upstreams"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["prices"] }),
        queryClient.invalidateQueries({ queryKey: ["exposure"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
      onSuccess(removed);
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : "Could not remove upstream.");
    },
  });

  return (
    <Dialog
      open={upstream !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !reauthOpen && !stepUpOpen) onClose();
      }}
    >
      <DialogContent
        data-testid="remove-upstream-dialog"
        onInteractOutside={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (stepUpOpen || reauthOpen) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Remove upstream {upstream ? sanitizeUntrustedText(upstream.name) : ""}?
          </DialogTitle>
          <DialogDescription>
            This permanently deletes the upstream, all {upstream?.credentials?.length ?? 0}{" "}
            associated credentials, and any per-upstream price overrides. Requires step-up password
            confirmation.
          </DialogDescription>
        </DialogHeader>

        {upstream && (
          <div className="mt-4 space-y-4">
            {error && (
              <Alert variant="danger" className="text-xs space-y-1.5">
                <p>{error}</p>
                <p>
                  <Link
                    to="/keys"
                    className="font-medium underline"
                    onClick={onClose}
                  >
                    Open Virtual Keys to revoke dependent keys
                  </Link>
                </p>
              </Alert>
            )}

            {dependentCount > 0 ? (
              <Alert variant="warn" className="text-xs flex items-start gap-2">
                <AlertTriangle
                  className="h-4 w-4 shrink-0 text-[var(--warn)] mt-0.5"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p>
                    {dependentCount}{" "}
                    {dependentCount === 1
                      ? "dependent virtual key"
                      : "dependent virtual keys"}{" "}
                    (active or disabled) currently use this upstream&apos;s credentials. Removal
                    will be refused until those keys are revoked.
                  </p>
                  {!error && (
                    <Link
                      to="/keys"
                      className="inline-block font-medium text-[var(--accent)] hover:underline"
                      onClick={onClose}
                    >
                      Manage Virtual Keys
                    </Link>
                  )}
                </div>
              </Alert>
            ) : (
              <Alert variant="info" className="text-xs">
                No non-revoked virtual keys depend on this upstream. Removing it wipes its{" "}
                {upstream.credentials?.length ?? 0}{" "}
                {(upstream.credentials?.length ?? 0) === 1 ? "credential" : "credentials"} and
                price overrides immediately.
              </Alert>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={removeMutation.isPending}
                onClick={() => {
                  setError(null);
                  removeMutation.mutate(upstream.id);
                }}
              >
                {removeMutation.isPending ? "Removing…" : "Remove upstream"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
