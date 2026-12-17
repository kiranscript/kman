import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Globe, Network, RefreshCw } from "lucide-react";
import { useState } from "react";
import { ApiError } from "../../api/client.ts";
import { SYSTEM_STATUS_QUERY_KEY } from "../../api/queryKeys.ts";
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
import {
  formatGeoIPAge,
  formatSystemTimestamp,
  type GeoIPStatus,
  type SystemStatus,
} from "./systemHelpers.ts";

function DatabaseStatusRow({
  testId,
  label,
  loaded,
  path,
  icon: Icon,
}: {
  testId: string;
  label: string;
  loaded: boolean;
  path?: string;
  icon: typeof Globe;
}) {
  return (
    <div
      data-testid={testId}
      className="rounded-lg border border-[var(--border)] bg-[var(--bg)]/50 p-4 space-y-2"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium text-sm">
          <Icon className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
          <span>{label}</span>
        </div>
        <Badge variant={loaded ? "success" : "neutral"}>
          {loaded ? "Loaded" : "Not loaded"}
        </Badge>
      </div>
      <div className="text-xs text-[var(--muted-fg)] break-all">
        {path ? (
          <code className="font-mono text-[var(--fg)]">{path}</code>
        ) : loaded ? (
          <span>Loaded in memory, with no file on disk</span>
        ) : (
          <span>Not configured or downloaded yet</span>
        )}
      </div>
    </div>
  );
}

export function GeoIPTab() {
  const { api } = useAuth();
  const queryClient = useQueryClient();

  const [mirrorSource, setMirrorSource] = useState("");
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateSuccess, setUpdateSuccess] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: SYSTEM_STATUS_QUERY_KEY,
    queryFn: () => api.fetchJson<SystemStatus>("/ui/api/system/status"),
  });

  const geoip: GeoIPStatus | undefined = statusQuery.data?.geoip;

  const handleUpdate = async () => {
    setUpdating(true);
    setUpdateError(null);
    setUpdateSuccess(null);
    try {
      const trimmedSource = mirrorSource.trim();
      const body = trimmedSource ? { source: trimmedSource } : {};
      const updated = await api.fetchJson<GeoIPStatus>("/ui/api/system/geoip/update", {
        method: "POST",
        body: JSON.stringify(body),
      });
      queryClient.setQueryData<SystemStatus>(SYSTEM_STATUS_QUERY_KEY, (prev) =>
        prev ? { ...prev, geoip: updated } : prev,
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SYSTEM_STATUS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ["events"] }),
        queryClient.invalidateQueries({ queryKey: ["keys"] }),
        queryClient.invalidateQueries({ queryKey: ["key"] }),
        queryClient.invalidateQueries({ queryKey: ["audit"] }),
        queryClient.invalidateQueries({ queryKey: ["overview"] }),
      ]);
      setUpdateSuccess(
        "DB-IP Lite databases downloaded and hot-reloaded without restarting kman.",
      );
    } catch (err) {
      if (err instanceof ApiError) {
        setUpdateError(err.message);
      } else {
        setUpdateError("Could not download or reload DB-IP Lite databases.");
      }
    } finally {
      setUpdating(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>GeoIP Databases</CardTitle>
        <CardDescription>
          Country and ASN visibility for traffic logs and country-lock policies via DB-IP Lite.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {statusQuery.isLoading ? (
          <p className="text-sm text-[var(--muted-fg)]">Loading GeoIP database status…</p>
        ) : statusQuery.isError ? (
          <Alert variant="danger" className="flex items-center justify-between gap-3">
            <span>
              {statusQuery.error instanceof ApiError
                ? statusQuery.error.message
                : "Failed to load GeoIP status."}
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
        ) : (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              <DatabaseStatusRow
                testId="geoip-country-status"
                label="Country database"
                loaded={Boolean(geoip?.country)}
                path={geoip?.country_path}
                icon={Globe}
              />
              <DatabaseStatusRow
                testId="geoip-asn-status"
                label="ASN database"
                loaded={Boolean(geoip?.asn)}
                path={geoip?.asn_path}
                icon={Network}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2 rounded-lg border border-[var(--border)] px-4 py-3 text-sm">
              <div>
                <p className="text-xs text-[var(--muted-fg)]">Last updated</p>
                <p className="font-medium tabular-nums" data-testid="geoip-updated-at">
                  {formatSystemTimestamp(geoip?.updated_at)}
                </p>
              </div>
              <div>
                <p className="text-xs text-[var(--muted-fg)]">Database age</p>
                <div className="flex items-center gap-2">
                  <p className="font-medium tabular-nums" data-testid="geoip-age-days">
                    {formatGeoIPAge(geoip?.age_days ?? 0, geoip?.updated_at)}
                  </p>
                  {geoip?.updated_at && geoip.age_days > 35 && (
                    <Badge variant="warn">Monthly refresh recommended</Badge>
                  )}
                </div>
              </div>
            </div>

            {updateError && (
              <Alert variant="danger" data-testid="geoip-update-error">
                {updateError}
              </Alert>
            )}
            {updateSuccess && (
              <Alert variant="success" data-testid="geoip-update-success">
                {updateSuccess}
              </Alert>
            )}

            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  data-testid="geoip-update-btn"
                  disabled={updating}
                  onClick={() => void handleUpdate()}
                >
                  {updating ? (
                    <>
                      <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                      <span>Downloading &amp; hot-reloading…</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-4 w-4" aria-hidden="true" />
                      <span>Download / Update DB-IP Lite</span>
                    </>
                  )}
                </Button>
                <span className="text-xs text-[var(--muted-fg)]">
                  Downloads only when triggered and hot-reloads active readers with zero restart.
                </span>
              </div>

              <details className="rounded-lg border border-[var(--border)] px-3.5 py-2.5 text-sm">
                <summary className="cursor-pointer text-xs font-medium text-[var(--muted-fg)] hover:text-[var(--fg)]">
                  Mirror URL override (optional)
                </summary>
                <div className="mt-3 space-y-1.5 max-w-lg">
                  <Label htmlFor="geoip-mirror-source">DB-IP Lite mirror base URL</Label>
                  <Input
                    id="geoip-mirror-source"
                    type="url"
                    placeholder="https://download.db-ip.com/free"
                    value={mirrorSource}
                    onChange={(e) => setMirrorSource(e.target.value)}
                  />
                  <p className="text-xs text-[var(--muted-fg)]">
                    Leave blank to use kman&apos;s configured GeoIP source or DB-IP Lite directly.
                  </p>
                </div>
              </details>
            </div>
          </>
        )}

        <p
          data-testid="geoip-attribution"
          className="text-xs text-[var(--muted-fg)] border-t border-[var(--border)] pt-3"
        >
          IP geolocation data by{" "}
          <a
            href="https://db-ip.com"
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:text-[var(--fg)]"
          >
            DB-IP.com
          </a>
          , licensed{" "}
          <a
            href="https://creativecommons.org/licenses/by/4.0/"
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:text-[var(--fg)]"
          >
            CC BY 4.0
          </a>
          .
        </p>
      </CardContent>
    </Card>
  );
}
