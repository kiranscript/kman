import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LogOut, ShieldCheck, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError } from "../../api/client.ts";
import type { BrowserSession, BrowserSessionList } from "../../api/types.ts";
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
import { formatRelativeTime } from "../../components/overview/overviewLogic.ts";
import { formatTimestamp } from "./settingsHelpers.ts";

export function SecuritySessionsTab() {
  const { api, cancelReauth } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSuccess, setPwSuccess] = useState<string | null>(null);

  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingAll, setRevokingAll] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);

  const sessionsQuery = useQuery({
    queryKey: ["auth", "sessions"],
    queryFn: () => api.fetchJson<BrowserSessionList>("/ui/api/auth/sessions"),
  });

  const redirectToLogin = () => {
    cancelReauth();
    queryClient.clear();
    navigate("/login", { replace: true });
    if (typeof window !== "undefined" && window.location.pathname.startsWith("/ui")) {
      window.location.assign("/ui/login");
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setPwError(null);
    setPwSuccess(null);
    if ([...newPassword].length < 12) {
      setPwError("New password must be at least 12 characters.");
      return;
    }
    if (new TextEncoder().encode(newPassword).length > 1024) {
      setPwError("New password must be at most 1024 bytes.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError("New passwords do not match.");
      return;
    }
    setPwBusy(true);
    try {
      await api.fetchJson<{ ok: boolean }>("/ui/api/auth/password", {
        method: "POST",
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPwSuccess("Operator password updated. Other sessions have been signed out.");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["auth", "sessions"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
    } catch (err) {
      if (err instanceof ApiError) {
        setPwError(
          err.isStepUpRequired
            ? "Step-up confirmation was cancelled. Operator password was not updated."
            : err.message,
        );
      } else {
        setPwError("Could not update password.");
      }
    } finally {
      setPwBusy(false);
    }
  };

  const handleRevokeSession = async (session: BrowserSession) => {
    setSessionError(null);
    setSessionNotice(null);
    setRevokingId(session.id);
    try {
      await api.fetchJson<BrowserSession>(
        `/ui/api/auth/sessions/${encodeURIComponent(session.id)}`,
        { method: "DELETE" },
      );
      if (session.current) {
        redirectToLogin();
        return;
      }
      setSessionNotice(`Session ${session.id} revoked.`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["auth", "sessions"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
    } catch (err) {
      if (err instanceof ApiError) {
        setSessionError(err.message);
      } else {
        setSessionError("Could not revoke session.");
      }
    } finally {
      setRevokingId(null);
    }
  };

  const handleRevokeAll = async () => {
    setSessionError(null);
    setSessionNotice(null);
    setRevokingAll(true);
    try {
      await api.fetchJson<{ revoked: number }>("/ui/api/auth/sessions/revoke-all", {
        method: "POST",
      });
      redirectToLogin();
    } catch (err) {
      if (err instanceof ApiError) {
        setSessionError(err.message);
      } else {
        setSessionError("Could not revoke all sessions.");
      }
    } finally {
      setRevokingAll(false);
    }
  };

  const sessions = sessionsQuery.data?.sessions ?? [];
  const nowMs = Date.now();

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Change Operator Password</CardTitle>
          <CardDescription>
            Updating the operator password requires step-up confirmation and signs out all other
            sessions.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={(e) => void handlePasswordSubmit(e)} className="space-y-4 max-w-md">
            {pwError && <Alert variant="danger">{pwError}</Alert>}
            {pwSuccess && (
              <Alert variant="success" data-testid="password-updated-alert">
                {pwSuccess}
              </Alert>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="sec-current-password">Current password</Label>
              <Input
                id="sec-current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sec-new-password">New password</Label>
              <Input
                id="sec-new-password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sec-confirm-password">Confirm new password</Label>
              <Input
                id="sec-confirm-password"
                type="password"
                autoComplete="new-password"
                minLength={12}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </div>
            <Button type="submit" disabled={pwBusy}>
              {pwBusy ? "Updating password…" : "Update operator password"}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
            <div className="min-w-0">
              <CardTitle>Active Dashboard Sessions</CardTitle>
              <CardDescription>
                Persistent browser sessions stored in SQLite across restarts. Revoking a session
                or signing out everywhere immediately ends active streams and invalidates cookies.
              </CardDescription>
            </div>
            <Button
              type="button"
              variant="danger"
              size="sm"
              data-testid="revoke-all-sessions-button"
              className="shrink-0 whitespace-nowrap"
              disabled={revokingAll || sessionsQuery.isLoading}
              onClick={() => void handleRevokeAll()}
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{revokingAll ? "Revoking all…" : "Revoke all sessions"}</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {sessionError && <Alert variant="danger">{sessionError}</Alert>}
          {sessionNotice && <Alert variant="success">{sessionNotice}</Alert>}

          {sessionsQuery.isLoading ? (
            <p className="text-sm text-[var(--muted-fg)]">Loading active sessions…</p>
          ) : sessionsQuery.isError ? (
            <Alert variant="danger">
              {sessionsQuery.error instanceof ApiError
                ? sessionsQuery.error.message
                : "Could not load active sessions."}
            </Alert>
          ) : sessions.length === 0 ? (
            <p className="text-sm text-[var(--muted-fg)]">No active sessions found.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
              <table className="stack-table w-full border-collapse text-left text-sm">
                <thead className="border-b border-[var(--border)] bg-[var(--muted)]/60 text-xs font-medium text-[var(--muted-fg)]">
                  <tr>
                    <th className="px-3 py-2.5">Client &amp; Session</th>
                    <th className="px-3 py-2.5">IP Address</th>
                    <th className="px-3 py-2.5">Activity</th>
                    <th className="px-3 py-2.5">Expires</th>
                    <th className="px-3 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]">
                  {sessions.map((s) => {
                    const isElevated = Boolean(
                      s.elevated_until && Date.parse(s.elevated_until) > nowMs,
                    );
                    const isRevoking = revokingId === s.id;
                    return (
                      <tr key={s.id} data-testid={`session-row-${s.id}`} className="align-top">
                        <td data-label="Client & Session" className="px-3 py-2.5">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium">{s.client || "Browser"}</span>
                              {s.current && <Badge variant="accent">Current</Badge>}
                              {isElevated && (
                                <Badge variant="success">
                                  <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                                  Elevated
                                </Badge>
                              )}
                              {s.remembered && <Badge variant="neutral">30-day</Badge>}
                            </div>
                            <div className="font-mono text-xs text-[var(--muted-fg)]">{s.id}</div>
                          </div>
                        </td>
                        <td data-label="IP Address" className="px-3 py-2.5 font-mono text-xs">
                          {s.client_ip || "loopback"}
                        </td>
                        <td data-label="Activity" className="px-3 py-2.5 text-xs text-[var(--muted-fg)]">
                          <div>
                            <div title={formatTimestamp(s.last_used_at)}>
                              Active {formatRelativeTime(s.last_used_at)}
                            </div>
                            <div title={formatTimestamp(s.created_at)}>
                              Signed in {formatRelativeTime(s.created_at)}
                            </div>
                          </div>
                        </td>
                        <td data-label="Expires" className="px-3 py-2.5 text-xs text-[var(--muted-fg)]">
                          <div>
                            <div title={formatTimestamp(s.idle_until)}>
                              If idle: {formatRelativeTime(s.idle_until)}
                            </div>
                            <div title={formatTimestamp(s.expires_at)}>
                              At most: {formatRelativeTime(s.expires_at)}
                            </div>
                          </div>
                        </td>
                        <td data-label="Action" className="px-3 py-2.5 text-right">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Revoke session ${s.id}`}
                            disabled={isRevoking || revokingAll}
                            onClick={() => void handleRevokeSession(s)}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{isRevoking ? "Revoking…" : "Revoke"}</span>
                          </Button>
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
    </div>
  );
}
