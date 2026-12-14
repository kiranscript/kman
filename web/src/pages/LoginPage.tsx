import { KeyRound, Lock, Moon, Sun } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { ApiError } from "../api/client.ts";
import type { CreatedBrowserSession } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { Alert } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";

function safeNextRouterPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/ui")) {
    return "/";
  }
  const sub = raw === "/ui" ? "/" : raw.slice("/ui".length);
  if (
    !sub.startsWith("/") ||
    sub.startsWith("//") ||
    sub.includes("\\") ||
    sub.startsWith("/login") ||
    sub.startsWith("/setup")
  ) {
    return "/";
  }
  return sub;
}

export function LoginPage() {
  const {
    api,
    loading,
    needsSetup,
    authenticated,
    demo,
    theme,
    toggleTheme,
    applyAuthenticatedSession,
    loginDemo,
  } = useAuth();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryRemaining, setRetryRemaining] = useState(0);

  const nextPath = safeNextRouterPath(searchParams.get("next"));

  useEffect(() => {
    if (retryRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setRetryRemaining((s) => (s > 1 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryRemaining]);

  if (!loading && authenticated) {
    return <Navigate to={nextPath} replace />;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || retryRemaining > 0) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.fetchJson<CreatedBrowserSession>("/ui/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ password, remember }),
      });
      setPassword("");
      applyAuthenticatedSession(created.session);
      navigate(nextPath, { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.retryAfterSeconds) {
          setRetryRemaining(err.retryAfterSeconds);
        }
        setError(err.message);
      } else {
        setError("Sign-in failed. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[var(--bg)] text-[var(--fg)]">
      {demo && (
        <div
          data-testid="demo-banner"
          className="border-b border-[var(--warn)]/40 bg-[var(--warn-bg)] px-4 py-2 text-xs font-medium text-center"
        >
          DEMO MODE — Throwaway install with simulated traffic.
        </div>
      )}

      <div className="flex justify-end p-4">
        <Button
          variant="ghost"
          size="sm"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        >
          {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </Button>
      </div>

      <main className="flex-1 flex items-center justify-center p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <div className="flex items-center gap-2.5 mb-2">
              <img src="/ui/icon.svg" alt="kman" className="h-7 w-7 rounded" />
              <span className="text-lg font-bold">kman</span>
            </div>
            <CardTitle className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
              <span>Sign in to dashboard</span>
            </CardTitle>
            <CardDescription>
              Enter your operator password to unlock the security console.
            </CardDescription>
          </CardHeader>

          <CardContent>
            {loading ? (
              <p className="text-sm text-[var(--muted-fg)]">Checking install status…</p>
            ) : needsSetup ? (
              <Alert variant="warn" className="space-y-2">
                <p className="font-medium flex items-center gap-2">
                  <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
                  Initial setup required
                </p>
                <p className="text-xs text-[var(--muted-fg)]">
                  No operator password has been configured yet. Open the one-time setup link printed
                  when kman started to finish browser onboarding.
                </p>
              </Alert>
            ) : (
              <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
                {error && (
                  <Alert variant="danger" data-testid="login-error">
                    <p>{error}</p>
                    {retryRemaining > 0 && (
                      <p className="mt-1 text-xs font-medium" data-testid="rate-limit-countdown">
                        Try again in {retryRemaining}s.
                      </p>
                    )}
                  </Alert>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="login-password">Operator password</Label>
                  <Input
                    id="login-password"
                    type="password"
                    autoComplete="current-password"
                    autoFocus
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </div>

                <div className="flex items-center gap-2">
                  <Checkbox
                    id="login-remember"
                    checked={remember}
                    onCheckedChange={(checked) => setRemember(checked === true)}
                  />
                  <Label htmlFor="login-remember" className="text-sm font-normal cursor-pointer">
                    Stay signed in for 30 days
                  </Label>
                </div>

                <Button
                  type="submit"
                  className="w-full"
                  disabled={busy || retryRemaining > 0}
                >
                  {busy
                    ? "Signing in…"
                    : retryRemaining > 0
                      ? `Wait ${retryRemaining}s`
                      : "Sign in"}
                </Button>
                {demo && (
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full"
                    data-testid="demo-continue"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setBusy(true);
                      void loginDemo()
                        .then(() => {
                          navigate(nextPath, { replace: true });
                        })
                        .catch((err) => {
                          if (err instanceof ApiError) {
                            setError(err.message);
                          } else {
                            setError("Unable to open demo session. Please try again.");
                          }
                        })
                        .finally(() => setBusy(false));
                    }}
                  >
                    Continue to Demo
                  </Button>
                )}
              </form>
            )}
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
