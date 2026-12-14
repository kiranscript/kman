import {
  Bell,
  CheckCircle2,
  KeyRound,
  Lock,
  Moon,
  Server,
  ShieldCheck,
  Sun,
} from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import type {
  components,
  CreatedBrowserSession,
  SetupTokenInfo,
} from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { ShowOnceSecretModal } from "../components/ShowOnceSecretModal.tsx";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card.tsx";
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

type Preset = components["schemas"]["Preset"];
type Upstream = components["schemas"]["Upstream"];
type CreatedKey = components["schemas"]["CreatedKey"];
type CreatedChannel = components["schemas"]["CreatedChannel"];

interface RevealedSecretPayload {
  title: string;
  description: string;
  secretLabel: string;
  secret: string;
  snippets?: KeySnippets;
}

const steps = [
  { id: 1, label: "Operator password" },
  { id: 2, label: "First upstream" },
  { id: 3, label: "First virtual key" },
  { id: 4, label: "Alert channel" },
] as const;

export function SetupWizardPage() {
  const { token = "" } = useParams();
  const navigate = useNavigate();
  const { api, theme, toggleTheme, applyAuthenticatedSession, refreshStatus } = useAuth();

  const [checkingToken, setCheckingToken] = useState(true);
  const [tokenInfo, setTokenInfo] = useState<SetupTokenInfo | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [resetDone, setResetDone] = useState(false);

  // Step 1 state
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [step1Busy, setStep1Busy] = useState(false);
  const [step1Error, setStep1Error] = useState<string | null>(null);

  // Step 2 state
  const [presets, setPresets] = useState<Preset[]>([]);
  const [presetName, setPresetName] = useState<string>("openai");
  const [upstreamMode, setUpstreamMode] = useState<"preset" | "custom">("preset");
  const [upstreamName, setUpstreamName] = useState("openai");
  const [customHost, setCustomHost] = useState("");
  const [customPort, setCustomPort] = useState("443");
  const [customProfile, setCustomProfile] = useState<"openai" | "anthropic" | "generic">("openai");
  const [credentialName, setCredentialName] = useState("main");
  const [credentialSecret, setCredentialSecret] = useState("");
  const [step2Busy, setStep2Busy] = useState(false);
  const [step2Error, setStep2Error] = useState<string | null>(null);
  const [createdUpstream, setCreatedUpstream] = useState<Upstream | null>(null);

  // Step 3 state
  const [keyName, setKeyName] = useState("app-default");
  const [dailyCapDollars, setDailyCapDollars] = useState("5");
  const [step3Busy, setStep3Busy] = useState(false);
  const [step3Error, setStep3Error] = useState<string | null>(null);
  const [keyCreatedId, setKeyCreatedId] = useState<string | null>(null);

  // Step 4 state
  const [channelKind, setChannelKind] = useState<"slack" | "webhook">("webhook");
  const [channelName, setChannelName] = useState("primary-alerts");
  const [channelURL, setChannelURL] = useState("");
  const [minSeverity, setMinSeverity] = useState<"low" | "medium" | "high" | "critical">("medium");
  const [step4Busy, setStep4Busy] = useState(false);
  const [step4Error, setStep4Error] = useState<string | null>(null);
  const [channelSaved, setChannelSaved] = useState(false);

  // Show-once secret strictly in React component state (never storage/URL).
  const secretModal = useShowOnceSecret<RevealedSecretPayload>(null);
  const [afterSecretAction, setAfterSecretAction] = useState<"advance_step4" | "finish_wizard" | null>(null);

  useTransientSecretClear(() => {
    setPassword("");
    setConfirmPassword("");
    setCredentialSecret("");
    setChannelURL("");
  });

  useEffect(() => {
    let active = true;
    setCheckingToken(true);
    setTokenError(null);
    void api
      .fetchJson<SetupTokenInfo>(`/ui/api/auth/setup/${encodeURIComponent(token)}`)
      .then((info) => {
        if (!active) return;
        setTokenInfo(info);
      })
      .catch((err: unknown) => {
        if (!active) return;
        if (err instanceof ApiError) {
          setTokenError(err.message);
        } else {
          setTokenError("Setup link is invalid, expired, or already used.");
        }
      })
      .finally(() => {
        if (active) setCheckingToken(false);
      });
    return () => {
      active = false;
    };
  }, [api, token]);

  useEffect(() => {
    if (step !== 2) return;
    let active = true;
    void api.v1
      .get("/admin/v1/presets")
      .then((res) => {
        if (!active) return;
        setPresets(res.presets);
        if (res.presets.length > 0 && !res.presets.some((p) => p.name === presetName)) {
          const first = res.presets[0]!;
          setPresetName(first.name);
          setUpstreamName(first.name);
        }
      })
      .catch(() => {
        // Ignore if presets fail; user can still use custom upstream.
      });
    return () => {
      active = false;
    };
  }, [api, presetName, step]);

  const handleStep1Submit = async (e: FormEvent) => {
    e.preventDefault();
    setStep1Error(null);
    if (password.length < 12) {
      setStep1Error("Password must be at least 12 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setStep1Error("Passwords do not match.");
      return;
    }
    setStep1Busy(true);
    try {
      const created = await api.fetchJson<CreatedBrowserSession>(
        `/ui/api/auth/setup/${encodeURIComponent(token)}`,
        {
          method: "POST",
          body: JSON.stringify({ password }),
        },
      );
      setPassword("");
      setConfirmPassword("");
      applyAuthenticatedSession(created.session);
      await refreshStatus();
      if (tokenInfo?.purpose === "reset") {
        setResetDone(true);
      } else {
        setStep(2);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setStep1Error(err.message);
      } else {
        setStep1Error("Failed to save operator password.");
      }
    } finally {
      setStep1Busy(false);
    }
  };

  const handleStep2Submit = async (e: FormEvent) => {
    e.preventDefault();
    setStep2Error(null);
    if (!credentialSecret.trim()) {
      setStep2Error("Credential secret is required.");
      return;
    }
    setStep2Busy(true);
    try {
      const body: components["schemas"]["AddUpstreamRequest"] =
        upstreamMode === "preset"
          ? {
              preset: presetName,
              name: upstreamName.trim() || presetName,
              credential: {
                name: credentialName.trim() || "main",
                secret: credentialSecret.trim(),
              },
            }
          : {
              name: upstreamName.trim() || "custom",
              profile: customProfile,
              host: customHost.trim(),
              port: Number.parseInt(customPort, 10) || 443,
              tls: true,
              path_allowlist: ["* /**"],
              credential: {
                name: credentialName.trim() || "main",
                secret: credentialSecret.trim(),
              },
            };

      const created = await api.v1.post("/admin/v1/upstreams", { body });
      setCredentialSecret("");
      setCreatedUpstream(created);
      if (created.profile === "generic") {
        setDailyCapDollars("");
      } else {
        setDailyCapDollars("5");
      }
      setStep(3);
    } catch (err) {
      if (err instanceof ApiError) {
        setStep2Error(err.message);
      } else {
        setStep2Error("Could not create upstream and credential.");
      }
    } finally {
      setStep2Busy(false);
    }
  };

  const handleStep3Submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!createdUpstream) return;
    setStep3Error(null);

    let policy: Record<string, unknown> | undefined;
    const capTrim = dailyCapDollars.trim();
    if (capTrim !== "") {
      const parsed = Number(capTrim);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        setStep3Error("Daily spend cap must be a positive dollar amount or left blank.");
        return;
      }
      policy = { daily_cap_micro: Math.round(parsed * 1_000_000) };
    }

    setStep3Busy(true);
    try {
      const created: CreatedKey = await api.v1.post("/admin/v1/keys", {
        body: {
          upstream: createdUpstream.id,
          name: keyName.trim() || undefined,
          policy,
        },
      });
      setKeyCreatedId(created.key.id);
      const baseURL =
        created.proxy_url && created.sdk_base_path
          ? `${created.proxy_url}${created.sdk_base_path}`
          : createdUpstream.base_url ?? "";

      setAfterSecretAction("advance_step4");
      secretModal.present({
        title: `Virtual key created: ${created.key.name || created.key.id}`,
        description:
          "Copy this virtual key and SDK snippet now. kman stores only its hash and never displays it again.",
        secretLabel: "Virtual key",
        secret: created.secret,
        snippets: buildKeySnippets({
          secret: created.secret,
          baseURL,
          sdkEnv: created.sdk_env,
          profile: createdUpstream.profile,
        }),
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setStep3Error(err.message);
      } else {
        setStep3Error("Could not create virtual key.");
      }
    } finally {
      setStep3Busy(false);
    }
  };

  const handleStep4Submit = async (e: FormEvent) => {
    e.preventDefault();
    setStep4Error(null);
    if (!channelURL.trim()) {
      setStep4Error("Endpoint URL is required.");
      return;
    }
    setStep4Busy(true);
    try {
      const created: CreatedChannel = await api.v1.post("/admin/v1/channels", {
        body: {
          name: channelName.trim() || "primary-alerts",
          kind: channelKind,
          url: channelURL.trim(),
          min_severity: minSeverity,
          lifecycle_alerts: true,
        },
      });
      setChannelSaved(true);
      if (created.signing_secret) {
        setAfterSecretAction("finish_wizard");
        secretModal.present({
          title: `Webhook signing secret: ${created.channel.name}`,
          description:
            "Use this HMAC secret to verify alert signatures from kman. It is shown only once.",
          secretLabel: "Signing secret",
          secret: created.signing_secret,
        });
      } else {
        navigate("/", { replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setStep4Error(err.message);
      } else {
        setStep4Error("Could not create alert channel.");
      }
    } finally {
      setStep4Busy(false);
    }
  };

  const handleSecretModalClear = () => {
    secretModal.clear();
    if (afterSecretAction === "advance_step4") {
      setAfterSecretAction(null);
      setStep(4);
    } else if (afterSecretAction === "finish_wizard") {
      setAfterSecretAction(null);
      navigate("/", { replace: true });
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg)] text-[var(--fg)]">
      <header className="border-b border-[var(--border)] bg-[var(--card)] px-6 py-3 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <img src="/ui/icon.svg" alt="kman" className="h-6 w-6 rounded" />
          <span className="font-bold">kman setup</span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </Button>
      </header>

      <main className="flex-1 flex flex-col items-center justify-center p-6">
        <div className="w-full max-w-2xl space-y-6">
          {checkingToken ? (
            <Card>
              <CardContent className="py-8 text-center text-sm text-[var(--muted-fg)]">
                Verifying setup link…
              </CardContent>
            </Card>
          ) : tokenError && step === 1 && !resetDone ? (
            <Card>
              <CardHeader>
                <CardTitle>Setup link unavailable</CardTitle>
                <CardDescription>{tokenError}</CardDescription>
              </CardHeader>
              <CardContent className="flex gap-3">
                <Button asChild variant="primary">
                  <Link to="/login">Go to sign in</Link>
                </Button>
              </CardContent>
            </Card>
          ) : resetDone ? (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <CheckCircle2 className="h-5 w-5 text-[var(--ok)]" aria-hidden="true" />
                  <span>Operator password updated</span>
                </CardTitle>
                <CardDescription>
                  Your new password is active and prior dashboard sessions have been signed out.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Button onClick={() => navigate("/", { replace: true })}>
                  Continue to dashboard
                </Button>
              </CardContent>
            </Card>
          ) : (
            <>
              <ol className="grid grid-cols-2 sm:grid-cols-4 gap-2" aria-label="Onboarding steps">
                {steps.map((s) => {
                  const active = step === s.id;
                  const done = step > s.id;
                  return (
                    <li
                      key={s.id}
                      className={cn(
                        "rounded-lg border px-3 py-2 text-xs font-medium flex items-center gap-2",
                        active
                          ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--fg)]"
                          : done
                            ? "border-[var(--ok)]/40 bg-[var(--ok-bg)] text-[var(--ok)]"
                            : "border-[var(--border)] bg-[var(--card)] text-[var(--muted-fg)]",
                      )}
                    >
                      <span className="font-mono">{s.id}.</span>
                      <span>{s.label}</span>
                    </li>
                  );
                })}
              </ol>

              {step === 1 && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Lock className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
                      <span>
                        {tokenInfo?.purpose === "reset"
                          ? "Reset operator password"
                          : "Set operator password"}
                      </span>
                    </CardTitle>
                    <CardDescription>
                      Choose a strong password (at least 12 characters). It protects dashboard
                      sign-ins and high-risk step-up actions.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <form onSubmit={(e) => void handleStep1Submit(e)} className="space-y-4">
                      {step1Error && <Alert variant="danger">{step1Error}</Alert>}
                      <div className="space-y-1.5">
                        <Label htmlFor="setup-password">Operator password</Label>
                        <Input
                          id="setup-password"
                          type="password"
                          autoComplete="new-password"
                          autoFocus
                          minLength={12}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          required
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="setup-password-confirm">Confirm password</Label>
                        <Input
                          id="setup-password-confirm"
                          type="password"
                          autoComplete="new-password"
                          minLength={12}
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          required
                        />
                      </div>
                      <div className="flex justify-end">
                        <Button type="submit" disabled={step1Busy}>
                          {step1Busy ? "Saving password…" : "Save password & continue"}
                        </Button>
                      </div>
                    </form>
                  </CardContent>
                </Card>
              )}

              {step === 2 && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Server className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
                      <span>Connect first upstream &amp; credential</span>
                    </CardTitle>
                    <CardDescription>
                      kman seals your upstream credential in its encrypted vault and never exposes
                      it to apps.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <form onSubmit={(e) => void handleStep2Submit(e)} className="space-y-4">
                      {step2Error && <Alert variant="danger">{step2Error}</Alert>}

                      <div className="flex gap-2">
                        <Button
                          type="button"
                          variant={upstreamMode === "preset" ? "primary" : "outline"}
                          size="sm"
                          onClick={() => setUpstreamMode("preset")}
                        >
                          Use preset
                        </Button>
                        <Button
                          type="button"
                          variant={upstreamMode === "custom" ? "primary" : "outline"}
                          size="sm"
                          onClick={() => setUpstreamMode("custom")}
                        >
                          Custom upstream
                        </Button>
                      </div>

                      {upstreamMode === "preset" ? (
                        <div className="space-y-1.5">
                          <Label htmlFor="wizard-preset">Preset</Label>
                          <Select
                            value={presetName}
                            onValueChange={(val) => {
                              setPresetName(val);
                              setUpstreamName(val);
                            }}
                          >
                            <SelectTrigger id="wizard-preset" aria-label="Preset">
                              <SelectValue placeholder="Choose a preset" />
                            </SelectTrigger>
                            <SelectContent>
                              {presets.map((p) => (
                                <SelectItem key={p.name} value={p.name}>
                                  {p.title} ({p.name})
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ) : (
                        <div className="grid sm:grid-cols-3 gap-3">
                          <div className="space-y-1.5 sm:col-span-2">
                            <Label htmlFor="wizard-custom-host">Upstream host</Label>
                            <Input
                              id="wizard-custom-host"
                              placeholder="api.example.com"
                              value={customHost}
                              onChange={(e) => setCustomHost(e.target.value)}
                              required
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="wizard-custom-port">Port</Label>
                            <Input
                              id="wizard-custom-port"
                              value={customPort}
                              onChange={(e) => setCustomPort(e.target.value)}
                            />
                          </div>
                          <div className="space-y-1.5 sm:col-span-3">
                            <Label htmlFor="wizard-custom-profile">API profile</Label>
                            <Select
                              value={customProfile}
                              onValueChange={(v) =>
                                setCustomProfile(v as "openai" | "anthropic" | "generic")
                              }
                            >
                              <SelectTrigger id="wizard-custom-profile">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="openai">OpenAI-compatible</SelectItem>
                                <SelectItem value="anthropic">Anthropic</SelectItem>
                                <SelectItem value="generic">Generic HTTPS</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      )}

                      <div className="grid sm:grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                          <Label htmlFor="wizard-upstream-name">Upstream name</Label>
                          <Input
                            id="wizard-upstream-name"
                            value={upstreamName}
                            onChange={(e) => setUpstreamName(e.target.value)}
                            required
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="wizard-cred-name">Credential name</Label>
                          <Input
                            id="wizard-cred-name"
                            value={credentialName}
                            onChange={(e) => setCredentialName(e.target.value)}
                            required
                          />
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="wizard-cred-secret">Credential secret</Label>
                        <Input
                          id="wizard-cred-secret"
                          type="password"
                          autoComplete="off"
                          placeholder="sk-..."
                          value={credentialSecret}
                          onChange={(e) => setCredentialSecret(e.target.value)}
                          required
                        />
                      </div>

                      <div className="flex items-center justify-between pt-2">
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => navigate("/", { replace: true })}
                        >
                          Skip setup wizard
                        </Button>
                        <Button type="submit" disabled={step2Busy}>
                          {step2Busy ? "Saving upstream…" : "Connect upstream & continue"}
                        </Button>
                      </div>
                    </form>
                  </CardContent>
                </Card>
              )}

              {step === 3 && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <KeyRound className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
                      <span>Create first virtual key</span>
                    </CardTitle>
                    <CardDescription>
                      Issue a metered virtual key for{" "}
                      <span className="font-medium text-[var(--fg)]">
                        {createdUpstream?.name ?? "your upstream"}
                      </span>{" "}
                      and get ready-to-paste SDK snippets.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {keyCreatedId ? (
                      <div className="space-y-4">
                        <Alert variant="success">
                          Virtual key <strong>{keyName || keyCreatedId}</strong> created. The raw
                          secret has been cleared from browser memory.
                        </Alert>
                        <div className="flex justify-end">
                          <Button onClick={() => setStep(4)}>Continue to alert channel</Button>
                        </div>
                      </div>
                    ) : (
                      <form onSubmit={(e) => void handleStep3Submit(e)} className="space-y-4">
                        {step3Error && <Alert variant="danger">{step3Error}</Alert>}

                        <div className="grid sm:grid-cols-2 gap-3">
                          <div className="space-y-1.5">
                            <Label htmlFor="wizard-key-name">Virtual key name</Label>
                            <Input
                              id="wizard-key-name"
                              value={keyName}
                              onChange={(e) => setKeyName(e.target.value)}
                              placeholder="my-app"
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="wizard-daily-cap">Daily spend cap (USD, optional)</Label>
                            <Input
                              id="wizard-daily-cap"
                              type="number"
                              min="0.01"
                              step="0.01"
                              value={dailyCapDollars}
                              onChange={(e) => setDailyCapDollars(e.target.value)}
                              placeholder="5.00"
                            />
                          </div>
                        </div>

                        <div className="flex items-center justify-between pt-2">
                          <Button type="button" variant="ghost" onClick={() => setStep(4)}>
                            Skip key creation
                          </Button>
                          <Button type="submit" disabled={step3Busy}>
                            {step3Busy ? "Creating key…" : "Create virtual key"}
                          </Button>
                        </div>
                      </form>
                    )}
                  </CardContent>
                </Card>
              )}

              {step === 4 && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Bell className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
                      <span>Add an optional alert channel</span>
                    </CardTitle>
                    <CardDescription>
                      Receive immediate notifications when a leak, canary hit, or spend threshold
                      triggers.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    {channelSaved ? (
                      <div className="space-y-4">
                        <Alert variant="success">Alert channel saved.</Alert>
                        <Button onClick={() => navigate("/", { replace: true })}>
                          Open dashboard
                        </Button>
                      </div>
                    ) : (
                      <form onSubmit={(e) => void handleStep4Submit(e)} className="space-y-4">
                        {step4Error && <Alert variant="danger">{step4Error}</Alert>}

                        <div className="grid sm:grid-cols-3 gap-3">
                          <div className="space-y-1.5">
                            <Label htmlFor="wizard-channel-kind">Channel type</Label>
                            <Select
                              value={channelKind}
                              onValueChange={(v) => setChannelKind(v as "slack" | "webhook")}
                            >
                              <SelectTrigger id="wizard-channel-kind">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="webhook">Signed webhook</SelectItem>
                                <SelectItem value="slack">Slack webhook</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="wizard-channel-name">Channel name</Label>
                            <Input
                              id="wizard-channel-name"
                              value={channelName}
                              onChange={(e) => setChannelName(e.target.value)}
                              required
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="wizard-channel-severity">Minimum severity</Label>
                            <Select
                              value={minSeverity}
                              onValueChange={(v) =>
                                setMinSeverity(v as "low" | "medium" | "high" | "critical")
                              }
                            >
                              <SelectTrigger id="wizard-channel-severity">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="low">Low</SelectItem>
                                <SelectItem value="medium">Medium</SelectItem>
                                <SelectItem value="high">High</SelectItem>
                                <SelectItem value="critical">Critical</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <Label htmlFor="wizard-channel-url">Webhook URL</Label>
                          <Input
                            id="wizard-channel-url"
                            type="url"
                            placeholder="https://hooks.example.com/kman"
                            value={channelURL}
                            onChange={(e) => setChannelURL(e.target.value)}
                          />
                        </div>

                        <div className="flex items-center justify-between pt-2">
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => navigate("/", { replace: true })}
                          >
                            Skip &amp; open dashboard
                          </Button>
                          <Button type="submit" disabled={step4Busy}>
                            {step4Busy ? "Saving channel…" : "Save alert channel & finish"}
                          </Button>
                        </div>
                      </form>
                    )}
                  </CardContent>
                </Card>
              )}

              <div className="flex items-center justify-center gap-2 text-xs text-[var(--muted-fg)]">
                <Badge variant="neutral">
                  <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                  Browser-native Argon2id auth
                </Badge>
              </div>
            </>
          )}
        </div>
      </main>

      <ShowOnceSecretModal
        secret={secretModal.value?.secret ?? null}
        onClear={handleSecretModalClear}
        title={secretModal.value?.title ?? ""}
        description={secretModal.value?.description}
        secretLabel={secretModal.value?.secretLabel}
        snippets={secretModal.value?.snippets}
        doneLabel="Continue"
      />
    </div>
  );
}
