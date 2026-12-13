import { LockKeyhole, ShieldCheck } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { ApiError } from "../api/client.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { Alert } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/checkbox.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

export function AuthOverlays() {
  const {
    reauthOpen,
    stepUpOpen,
    resolveReauthWithLogin,
    cancelReauth,
    resolveStepUpWithPassword,
    cancelStepUp,
  } = useAuth();

  return (
    <>
      {reauthOpen && (
        <SessionExpiredOverlay
          onLogin={resolveReauthWithLogin}
          onCancel={cancelReauth}
        />
      )}
      {stepUpOpen && (
        <StepUpOverlay
          onStepUp={resolveStepUpWithPassword}
          onCancel={cancelStepUp}
        />
      )}
    </>
  );
}

function SessionExpiredOverlay({
  onLogin,
  onCancel,
}: {
  onLogin: (password: string, remember: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryRemaining, setRetryRemaining] = useState(0);

  useEffect(() => {
    if (retryRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setRetryRemaining((s) => (s > 1 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryRemaining]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || retryRemaining > 0) return;
    setBusy(true);
    setError(null);
    try {
      await onLogin(password, remember);
      setPassword("");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.retryAfterSeconds) {
          setRetryRemaining(err.retryAfterSeconds);
        }
        setError(err.message);
      } else {
        setError("Could not sign in. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent data-testid="session-expired-overlay">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <LockKeyhole className="h-5 w-5 text-[var(--warn)]" aria-hidden="true" />
            <span>Session expired</span>
          </DialogTitle>
          <DialogDescription>
            Sign in again to keep your unsaved changes and continue where you left off.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void submit(e)} className="mt-4 space-y-4">
          {error && (
            <Alert variant="danger">
              {error}
              {retryRemaining > 0 ? ` Retry available in ${retryRemaining}s.` : ""}
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="reauth-password">Operator password</Label>
            <Input
              id="reauth-password"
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
              id="reauth-remember"
              checked={remember}
              onCheckedChange={(v) => setRemember(v === true)}
            />
            <Label htmlFor="reauth-remember" className="text-sm font-normal cursor-pointer">
              Stay signed in for 30 days
            </Label>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
              Sign out
            </Button>
            <Button type="submit" disabled={busy || retryRemaining > 0}>
              {busy ? "Signing in…" : "Sign in and continue"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function StepUpOverlay({
  onStepUp,
  onCancel,
}: {
  onStepUp: (password: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryRemaining, setRetryRemaining] = useState(0);

  useEffect(() => {
    if (retryRemaining <= 0) return;
    const timer = window.setInterval(() => {
      setRetryRemaining((s) => (s > 1 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryRemaining]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || retryRemaining > 0) return;
    setBusy(true);
    setError(null);
    try {
      await onStepUp(password);
      setPassword("");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.retryAfterSeconds) {
          setRetryRemaining(err.retryAfterSeconds);
        }
        setError(err.message);
      } else {
        setError("Password confirmation failed.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent data-testid="step-up-overlay">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
            <span>Confirm password to continue</span>
          </DialogTitle>
          <DialogDescription>
            This high-risk action requires step-up password confirmation (valid for 5 minutes).
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void submit(e)} className="mt-4 space-y-4">
          {error && (
            <Alert variant="danger">
              {error}
              {retryRemaining > 0 ? ` Retry available in ${retryRemaining}s.` : ""}
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="step-up-password">Current password</Label>
            <Input
              id="step-up-password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || retryRemaining > 0}>
              {busy ? "Confirming…" : "Confirm and continue"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
