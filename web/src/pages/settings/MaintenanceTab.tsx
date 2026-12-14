import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, FileUp, KeyRound, ShieldAlert, Trash2, UploadCloud, X } from "lucide-react";
import { useRef, useState, type DragEvent, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError } from "../../api/client.ts";
import { SYSTEM_STATUS_QUERY_KEY } from "../../api/queryKeys.ts";
import type { components } from "../../api/types.ts";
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
import { Checkbox } from "../../components/ui/checkbox.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { cn } from "../../lib/cn.ts";
import {
  AUDIT_PRUNE_CONFIRM_TEXT,
  defaultPruneCutoffLocal,
  formatBytes,
  formatSystemTimestamp,
  parsePruneBeforeTimestamp,
  resolvePostRestoreRoute,
  triggerBlobDownload,
  type RekeyResult,
  type RestoreResult,
  type SystemStatus,
} from "./systemHelpers.ts";

const MAX_RESTORE_BYTES = 512 * 1024 * 1024;

type PruneResult = components["schemas"]["PruneResult"];

function BackupCard() {
  const { api } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [downloaded, setDownloaded] = useState<{ filename: string; size: number } | null>(null);

  const handleDownload = async () => {
    setBusy(true);
    setError(null);
    setDownloaded(null);
    try {
      const { blob, filename } = await api.fetchBlob("/ui/api/v1/backup", { method: "POST" });
      const resolvedName = filename || "kman-backup.db";
      triggerBlobDownload(blob, resolvedName);
      setDownloaded({ filename: resolvedName, size: blob.size });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Could not download encrypted backup.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Encrypted Database Backup</CardTitle>
          <Badge variant="neutral">
            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
            Step-up protected
          </Badge>
        </div>
        <CardDescription>
          Download a consistent SQLite snapshot while kman runs. Secrets remain sealed and only
          open with your active master key.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && <Alert variant="danger">{error}</Alert>}
        {downloaded && (
          <Alert variant="success" data-testid="backup-success">
            Downloaded <strong>{downloaded.filename}</strong> ({formatBytes(downloaded.size)}).
          </Alert>
        )}
        <Button
          type="button"
          data-testid="maintenance-backup-btn"
          disabled={busy}
          onClick={() => void handleDownload()}
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          <span>{busy ? "Preparing encrypted backup…" : "Download encrypted backup"}</span>
        </Button>
      </CardContent>
    </Card>
  );
}

function PruneCard() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [before, setBefore] = useState(() => defaultPruneCutoffLocal());
  const [includeAuditLog, setIncludeAuditLog] = useState(false);
  const [auditConfirm, setAuditConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PruneResult | null>(null);

  const auditGateBlocked = includeAuditLog && auditConfirm.trim() !== AUDIT_PRUNE_CONFIRM_TEXT;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const parsed = parsePruneBeforeTimestamp(before);
    if (parsed.error || !parsed.iso) {
      setError(parsed.error ?? "Invalid cutoff timestamp.");
      return;
    }
    if (auditGateBlocked) {
      setError(`Type "${AUDIT_PRUNE_CONFIRM_TEXT}" to confirm deleting audit log entries.`);
      return;
    }

    setBusy(true);
    setResult(null);
    try {
      const res = await api.v1.post("/admin/v1/prune", {
        body: {
          before: parsed.iso,
          audit_log: includeAuditLog || undefined,
        },
      });
      setResult(res);
      setIncludeAuditLog(false);
      setAuditConfirm("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["events"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
        queryClient.invalidateQueries({ queryKey: SYSTEM_STATUS_QUERY_KEY }),
      ]);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Could not prune historical data.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Prune Historical Data</CardTitle>
          <Badge variant="neutral">
            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
            Step-up protected
          </Badge>
        </div>
        <CardDescription>
          Delete events, hourly usage rows, and delivered alerts older than a chosen date. Daily
          spend summaries and security incidents are always kept.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 max-w-xl">
          {error && (
            <Alert variant="danger" data-testid="prune-error">
              {error}
            </Alert>
          )}

          <div className="space-y-1.5 max-w-xs">
            <Label htmlFor="prune-before">Prune records older than</Label>
            <Input
              id="prune-before"
              type="datetime-local"
              step="1"
              value={before}
              onChange={(e) => setBefore(e.target.value)}
              required
            />
            <p className="text-xs text-[var(--muted-fg)]">
              Local date &amp; time (converted to UTC). Must not be in the future.
            </p>
          </div>

          <div className="space-y-3 rounded-lg border border-[var(--border)] p-3.5">
            <div className="flex items-center gap-2">
              <Checkbox
                id="prune-audit-log"
                checked={includeAuditLog}
                onCheckedChange={(checked) => {
                  const next = checked === true;
                  setIncludeAuditLog(next);
                  if (!next) {
                    setAuditConfirm("");
                  }
                }}
              />
              <Label htmlFor="prune-audit-log" className="font-normal cursor-pointer">
                Also prune audit log entries older than cutoff
              </Label>
            </div>

            {includeAuditLog && (
              <div className="space-y-3 pt-1">
                <Alert variant="warn">
                  Pruning the audit log permanently removes older operator and admin audit entries.
                  A record of this prune action itself is retained.
                </Alert>
                <div className="space-y-1.5 max-w-xs">
                  <Label htmlFor="prune-audit-confirm">
                    Type {AUDIT_PRUNE_CONFIRM_TEXT} to confirm audit log deletion
                  </Label>
                  <Input
                    id="prune-audit-confirm"
                    value={auditConfirm}
                    onChange={(e) => setAuditConfirm(e.target.value)}
                    placeholder={AUDIT_PRUNE_CONFIRM_TEXT}
                    autoComplete="off"
                  />
                </div>
              </div>
            )}
          </div>

          <Button
            type="submit"
            variant="danger"
            data-testid="maintenance-prune-btn"
            disabled={busy || auditGateBlocked}
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            <span>{busy ? "Pruning data…" : "Prune data"}</span>
          </Button>

          {result && (
            <div
              data-testid="prune-result"
              className="rounded-lg border border-[var(--ok)]/40 bg-[var(--ok-bg)] p-4 text-sm space-y-2"
            >
              <p className="font-medium text-[var(--ok)]">
                Pruned records older than {formatSystemTimestamp(result.before)}
              </p>
              <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div>
                  <dt className="text-[var(--muted-fg)]">Events</dt>
                  <dd className="text-base font-semibold tabular-nums text-[var(--fg)]">
                    {result.events}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-fg)]">Hourly usage</dt>
                  <dd className="text-base font-semibold tabular-nums text-[var(--fg)]">
                    {result.hourly_usage}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-fg)]">Delivered alerts</dt>
                  <dd className="text-base font-semibold tabular-nums text-[var(--fg)]">
                    {result.delivered_alerts}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--muted-fg)]">Audit log entries</dt>
                  <dd className="text-base font-semibold tabular-nums text-[var(--fg)]">
                    {result.audit_entries}
                  </dd>
                </div>
              </dl>
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

function RestoreCard() {
  const { api, cancelReauth, refreshStatus } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pickFile = (file: File | undefined) => {
    setError(null);
    if (!file) return;
    if (file.size === 0) {
      setSelectedFile(null);
      setError("Selected backup file is empty.");
      return;
    }
    if (file.size > MAX_RESTORE_BYTES) {
      setSelectedFile(null);
      setError("Backup file exceeds the 512 MiB upload limit.");
      return;
    }
    setSelectedFile(file);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    pickFile(e.dataTransfer?.files?.[0]);
  };

  const handleRestore = async () => {
    if (!selectedFile) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", selectedFile);
      const res = await api.fetchJson<RestoreResult>("/ui/api/system/restore", {
        method: "POST",
        body: form,
      });
      queryClient.clear();
      cancelReauth();
      try {
        await refreshStatus();
      } catch {
        // Proceed with redirect even if status probe fails transiently.
      }
      cancelReauth();
      navigate(resolvePostRestoreRoute(res), { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Could not restore database backup.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Online Database Restore</CardTitle>
          <Badge variant="neutral">
            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
            Step-up protected
          </Badge>
        </div>
        <CardDescription>
          Upload an encrypted kman <code>.db</code> backup to swap the live database online.
          Integrity and active master-key decryption are verified before touching live state, a{" "}
          <code>kman.db.before-restore</code> safety copy is kept, and all sessions are signed out
          after restore.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && (
          <Alert variant="danger" data-testid="restore-error">
            {error}
          </Alert>
        )}

        <div
          data-testid="restore-dropzone"
          onDragEnter={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragActive(true);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragActive(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragActive(false);
          }}
          onDrop={handleDrop}
          className={cn(
            "rounded-lg border-2 border-dashed p-6 text-center transition-colors",
            dragActive
              ? "border-[var(--accent)] bg-[var(--accent)]/5"
              : "border-[var(--border)] bg-[var(--bg)]/40",
          )}
        >
          <input
            ref={fileInputRef}
            id="restore-file-input"
            data-testid="restore-file-input"
            type="file"
            accept=".db,application/octet-stream,application/x-sqlite3"
            className="sr-only"
            onChange={(e) => {
              pickFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />

          <div className="flex flex-col items-center gap-2">
            <UploadCloud className="h-8 w-8 text-[var(--muted-fg)]" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-sm font-medium">
                Drop a <code>.db</code> backup file here, or choose a file from disk
              </p>
              <p className="text-xs text-[var(--muted-fg)]">
                Up to 512 MiB. Corrupted or mismatched-key backups are rejected safely.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-1"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <FileUp className="h-4 w-4" aria-hidden="true" />
              <span>Choose backup file</span>
            </Button>
          </div>
        </div>

        {selectedFile && (
          <div
            data-testid="restore-selected-file"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] px-3.5 py-2.5 text-sm"
          >
            <div className="min-w-0">
              <span className="font-mono text-xs font-medium">{selectedFile.name}</span>{" "}
              <span className="text-xs text-[var(--muted-fg)]">
                ({formatBytes(selectedFile.size)})
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Clear selected backup file"
              disabled={busy}
              onClick={() => {
                setSelectedFile(null);
                setError(null);
              }}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        )}

        <Button
          type="button"
          variant="danger"
          data-testid="maintenance-restore-btn"
          disabled={!selectedFile || busy}
          onClick={() => void handleRestore()}
        >
          <UploadCloud className="h-4 w-4" aria-hidden="true" />
          <span>{busy ? "Verifying & restoring…" : "Upload & restore database"}</span>
        </Button>
      </CardContent>
    </Card>
  );
}

function RekeyCard() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RekeyResult | null>(null);

  const statusQuery = useQuery({
    queryKey: SYSTEM_STATUS_QUERY_KEY,
    queryFn: () => api.fetchJson<SystemStatus>("/ui/api/system/status"),
  });

  const sys = statusQuery.data;
  const canRekey = Boolean(sys?.can_rekey_online);

  const handleRekey = async () => {
    if (!canRekey || !confirmed) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.fetchJson<RekeyResult>("/ui/api/system/rekey", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setResult(res);
      setConfirmed(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SYSTEM_STATUS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
      ]);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError("Could not rekey master key.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Online Master-Key Rekey</CardTitle>
          <div className="flex items-center gap-2">
            {sys && (
              <Badge variant="accent" data-testid="rekey-key-source">
                Key source: {sys.key_source || "unknown"}
              </Badge>
            )}
            <Badge variant="neutral">
              <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              Step-up protected
            </Badge>
          </div>
        </div>
        <CardDescription>
          Rotate the master key and data key, reseal all stored vault secrets atomically, and
          update the master-key file with zero proxy downtime.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {statusQuery.isLoading ? (
          <p className="text-sm text-[var(--muted-fg)]">Loading key-source status…</p>
        ) : statusQuery.isError ? (
          <Alert variant="danger" className="flex items-center justify-between gap-3">
            <span>
              {statusQuery.error instanceof ApiError
                ? statusQuery.error.message
                : "Failed to load key-source status."}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void statusQuery.refetch()}
            >
              Retry
            </Button>
          </Alert>
        ) : canRekey ? (
          <>
            <Alert variant="warn" data-testid="rekey-backup-reminder">
              <strong>Backup reminder:</strong> Download an encrypted database backup (and retain
              a copy of your current master key if needed for prior backups) before rekeying.
              Older backups can only be restored under the master key that created them.
            </Alert>

            {error && (
              <Alert variant="danger" data-testid="rekey-error">
                {error}
              </Alert>
            )}

            {result && (
              <Alert variant="success" data-testid="rekey-result" className="space-y-1">
                <p className="font-medium">
                  Master key and data key rotated successfully with zero downtime.
                </p>
                <dl className="grid gap-2 sm:grid-cols-3 pt-1 text-xs">
                  <div>
                    <dt className="text-[var(--muted-fg)]">New data key ID</dt>
                    <dd className="font-mono font-medium text-[var(--fg)]">{result.data_key_id}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--muted-fg)]">KEK fingerprint</dt>
                    <dd className="font-mono font-medium text-[var(--fg)] break-all">
                      {result.kek_fingerprint}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--muted-fg)]">Resealed secrets</dt>
                    <dd className="font-semibold tabular-nums text-[var(--fg)]">{result.secrets}</dd>
                  </div>
                </dl>
              </Alert>
            )}

            <div className="flex items-center gap-2">
              <Checkbox
                id="rekey-backup-confirm"
                checked={confirmed}
                onCheckedChange={(checked) => setConfirmed(checked === true)}
              />
              <Label htmlFor="rekey-backup-confirm" className="font-normal cursor-pointer">
                I have downloaded a backup and understand prior backups require the previous master
                key
              </Label>
            </div>

            <Button
              type="button"
              data-testid="maintenance-rekey-btn"
              disabled={!confirmed || busy}
              onClick={() => void handleRekey()}
            >
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              <span>{busy ? "Rotating master key…" : "Rekey master key"}</span>
            </Button>
          </>
        ) : (
          <>
            <Alert variant="info" data-testid="rekey-guidance">
              {sys?.rekey_guidance ||
                "Online rekey is only available when key_source is \"file\"."}
            </Alert>
            <Button type="button" data-testid="maintenance-rekey-btn" disabled>
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              <span>Rekey master key</span>
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function MaintenanceTab() {
  return (
    <div className="space-y-6">
      <BackupCard />
      <PruneCard />
      <RestoreCard />
      <RekeyCard />
    </div>
  );
}
