import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { ApiError } from "../../api/client.ts";
import type { BrowserSessionList } from "../../api/types.ts";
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

export function SecuritySessionsTab() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSuccess, setPwSuccess] = useState<string | null>(null);

  const sessionsQuery = useQuery({
    queryKey: ["auth", "sessions"],
    queryFn: () => api.fetchJson<BrowserSessionList>("/ui/api/auth/sessions"),
  });

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setPwError(null);
    setPwSuccess(null);
    if (newPassword.length < 12) {
      setPwError("New password must be at least 12 characters.");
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
      await queryClient.invalidateQueries({ queryKey: ["auth", "sessions"] });
    } catch (err) {
      if (err instanceof ApiError) {
        setPwError(err.message);
      } else {
        setPwError("Could not update password.");
      }
    } finally {
      setPwBusy(false);
    }
  };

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
          <CardTitle>Active Dashboard Sessions</CardTitle>
          <CardDescription>
            Persistent browser sessions stored in SQLite across restarts.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="space-y-2">
            {(sessionsQuery.data?.sessions ?? []).map((s) => (
              <div
                key={s.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] px-3 py-2 text-sm"
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 font-medium">
                    <span className="font-mono text-xs">{s.id}</span>
                    {s.current && <Badge variant="accent">Current</Badge>}
                    {s.remembered && <Badge variant="neutral">30-day</Badge>}
                  </div>
                  <p className="text-xs text-[var(--muted-fg)]">
                    {s.client || "Browser"} · {s.client_ip || "loopback"} · Expires{" "}
                    {new Date(s.expires_at).toLocaleString()}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
