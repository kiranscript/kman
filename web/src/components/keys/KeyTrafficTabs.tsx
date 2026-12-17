import { Globe, Info, ShieldAlert } from "lucide-react";
import { Link } from "react-router-dom";
import type { components } from "../../api/types.ts";
import { formatDurationSeconds, formatMicroUSD } from "../../lib/policyBuilder.ts";
import {
  incidentStateBadge,
  severityBadgeVariant,
  severityLabel,
} from "../../pages/OverviewPage.tsx";
import { formatDateTime } from "../../lib/format.ts";
import { rulesText } from "../overview/overviewLogic.ts";
import { Alert, Badge } from "../ui/alert.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs.tsx";

type KeyCallers = components["schemas"]["KeyCallers"];
type KeyClients = components["schemas"]["KeyClients"];
type KeyPlaces = components["schemas"]["KeyPlaces"];
type KeyRotations = components["schemas"]["KeyRotations"];
type Incident = components["schemas"]["Incident"];
type Place = components["schemas"]["Place"];
type GeoIP = components["schemas"]["GeoIP"];

const PLACE_GROUPS: ReadonlyArray<{
  kind: "country" | "asn" | "network" | "client";
  title: string;
}> = [
  { kind: "country", title: "Countries" },
  { kind: "asn", title: "Network operators (ASN)" },
  { kind: "network", title: "Networks (/24 or /64)" },
  { kind: "client", title: "Clients (User-Agent)" },
];

function GeoIPPrompt({ geoip }: { geoip?: GeoIP }) {
  if (!geoip || (geoip.country && geoip.asn)) return null;
  const missing: string[] = [];
  if (!geoip.country) missing.push("country");
  if (!geoip.asn) missing.push("ASN");
  return (
    <Alert variant="info" className="flex items-start gap-2.5" data-testid="geoip-missing-prompt">
      <Globe className="h-4 w-4 shrink-0 mt-0.5 text-[var(--accent)]" aria-hidden="true" />
      <div className="space-y-1 text-xs">
        <p className="font-medium">
          GeoIP {missing.join(" and ")} database{missing.length > 1 ? "s are" : " is"} not loaded.
        </p>
        <p className="text-[var(--muted-fg)]">
          Load DB-IP Lite databases to resolve caller countries and network operators automatically.{" "}
          <Link to="/settings/geoip" className="font-medium text-[var(--accent)] underline">
            Configure GeoIP in Settings
          </Link>
        </p>
      </div>
    </Alert>
  );
}

function ClientAddressesOffPrompt({ label }: { label: string }) {
  return (
    <Alert
      variant="info"
      className="flex items-start gap-2.5"
      data-testid="client-addresses-off-prompt"
    >
      <Info className="h-4 w-4 shrink-0 mt-0.5 text-[var(--accent)]" aria-hidden="true" />
      <div className="space-y-1 text-xs">
        <p className="font-medium">{label} are withheld while client addresses are off.</p>
        <p className="text-[var(--muted-fg)]">
          Turn on <strong className="font-semibold">Expose client addresses</strong> to view client IP addresses and /24 or /64
          networks here.{" "}
          <Link to="/settings" className="font-medium text-[var(--accent)] underline">
            Enable in Settings
          </Link>
        </p>
      </div>
    </Alert>
  );
}

function TabCount({ n }: { n: number }) {
  return (
    <span className="ml-1.5 rounded-full border border-[var(--border)] bg-[var(--card)] px-1.5 text-[11px] font-semibold tabular-nums text-[var(--muted-fg)]">
      {n}
    </span>
  );
}

export function KeyTrafficTabs({
  callers,
  clients,
  places,
  incidents,
  rotations,
  exposeClientAddresses,
}: {
  callers?: KeyCallers;
  clients?: KeyClients;
  places?: KeyPlaces;
  incidents: Incident[];
  rotations?: KeyRotations;
  exposeClientAddresses: boolean;
}) {
  const geoip = callers?.geoip ?? places?.geoip;

  const placesByKind = (kind: string): Place[] =>
    (places?.places ?? []).filter((p) => p.kind === kind);

  return (
    <Card data-testid="key-activity-tabs">
      <CardHeader>
        <CardTitle>Activity, Places, Incidents &amp; Rotations</CardTitle>
        <CardDescription>
          Callers over the last 7 days, all-time places seen, security incidents, and secret
          rotations.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="callers">
          <TabsList className="max-w-full flex-nowrap overflow-x-auto">
            <TabsTrigger value="callers">
              Callers (7 days) <TabCount n={callers?.total ?? 0} />
            </TabsTrigger>
            <TabsTrigger value="places">
              Places <TabCount n={places?.places.length ?? 0} />
            </TabsTrigger>
            <TabsTrigger value="incidents">
              Incidents <TabCount n={incidents.length} />
            </TabsTrigger>
            <TabsTrigger value="rotations">
              Rotations <TabCount n={rotations?.total ?? 0} />
            </TabsTrigger>
          </TabsList>

          <TabsContent value="callers" className="space-y-4">
            <GeoIPPrompt geoip={geoip} />
            {(!exposeClientAddresses || callers?.addresses_withheld) && (
              <ClientAddressesOffPrompt label="Client IP addresses" />
            )}

            {!callers || callers.callers.length === 0 ? (
              <p className="text-sm text-[var(--muted-fg)] py-4">
                No callers recorded in the last 7 days.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                <table className="stack-table w-full sm:min-w-[40rem] text-left text-sm" data-testid="callers-table">
                  <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase text-[var(--muted-fg)]">
                    <tr>
                      <th className="px-3 py-2">Client</th>
                      <th className="px-3 py-2">Location / ASN</th>
                      {exposeClientAddresses && <th className="px-3 py-2">Address</th>}
                      <th className="px-3 py-2 text-right">Forwarded</th>
                      <th className="px-3 py-2 text-right">Refused</th>
                      <th className="px-3 py-2">Known sources</th>
                      <th className="px-3 py-2">Last seen</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {callers.callers.map((c, idx) => (
                      <tr
                        key={`${c.client ?? ""}-${c.country ?? ""}-${c.asn ?? ""}-${c.address ?? ""}-${idx}`}
                      >
                        <td data-label="Client" className="px-3 py-2 font-mono text-xs">{c.client || "none"}</td>
                        <td data-label="Location / ASN" className="px-3 py-2 text-xs">
                          {[
                            c.country,
                            c.asn ? `AS${c.asn}${c.as_org ? ` (${c.as_org})` : ""}` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ") || "—"}
                        </td>
                        {exposeClientAddresses && (
                          <td data-label="Address" className="px-3 py-2 font-mono text-xs">{c.address || "—"}</td>
                        )}
                        <td data-label="Forwarded" className="px-3 py-2 text-right tabular-nums">{c.requests}</td>
                        <td data-label="Refused" className="px-3 py-2 text-right tabular-nums">{c.refused}</td>
                        <td data-label="Known sources" className="px-3 py-2">
                          {(c.known ?? []).length === 0 ? (
                            <span className="text-xs text-[var(--muted-fg)]">Not known</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {(c.known ?? []).map((k) => (
                                <Badge key={k.id} variant="success">
                                  {k.label}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </td>
                        <td data-label="Last seen" className="px-3 py-2 text-xs text-[var(--muted-fg)]">
                          {formatDateTime(c.last_seen)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {exposeClientAddresses && clients && clients.clients.length > 0 && (
              <div className="space-y-2 pt-2">
                <h3 className="text-sm font-semibold">
                  Observed client IP addresses ({clients.total})
                </h3>
                <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                  <table className="stack-table w-full sm:min-w-[40rem] text-left text-sm" data-testid="clients-table">
                    <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase text-[var(--muted-fg)]">
                      <tr>
                        <th className="px-3 py-2">Address</th>
                        <th className="px-3 py-2">Geo / ASN</th>
                        <th className="px-3 py-2 text-right">Requests</th>
                        <th className="px-3 py-2 text-right">Blocked</th>
                        <th className="px-3 py-2 text-right">Cost</th>
                        <th className="px-3 py-2">Last seen</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border)]">
                      {clients.clients.map((cl) => (
                        <tr key={cl.address}>
                          <td data-label="Address" className="px-3 py-2 font-mono text-xs">{cl.address}</td>
                          <td data-label="Geo / ASN" className="px-3 py-2 text-xs">
                            {[cl.country, cl.asn ? `AS${cl.asn}` : ""].filter(Boolean).join(" · ") ||
                              "—"}
                          </td>
                          <td data-label="Requests" className="px-3 py-2 text-right tabular-nums">{cl.requests}</td>
                          <td data-label="Blocked" className="px-3 py-2 text-right tabular-nums">{cl.blocked}</td>
                          <td data-label="Cost" className="px-3 py-2 text-right tabular-nums">
                            {formatMicroUSD(cl.cost_micro)}
                          </td>
                          <td data-label="Last seen" className="px-3 py-2 text-xs text-[var(--muted-fg)]">
                            {formatDateTime(cl.last_seen)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </TabsContent>

          <TabsContent value="places" className="space-y-4">
            <GeoIPPrompt geoip={geoip} />
            {(!exposeClientAddresses || places?.networks_withheld) && (
              <ClientAddressesOffPrompt label="Network places (/24 and /64)" />
            )}

            {!places || places.places.length === 0 ? (
              <p className="text-sm text-[var(--muted-fg)] py-4">
                No places have been recorded for this key yet.
              </p>
            ) : (
              <div className="grid gap-4 md:grid-cols-2" data-testid="places-grid">
                {PLACE_GROUPS.map((group) => {
                  const rows = placesByKind(group.kind);
                  return (
                    <div
                      key={group.kind}
                      className="rounded-lg border border-[var(--border)] p-3 space-y-2"
                    >
                      <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--muted-fg)]">
                        {group.title}
                      </h3>
                      {rows.length === 0 ? (
                        <p className="text-xs text-[var(--muted-fg)]">
                          {group.kind === "network" && !exposeClientAddresses
                            ? "Withheld while client addresses are off."
                            : "None recorded."}
                        </p>
                      ) : (
                        <ul className="divide-y divide-[var(--border)] text-xs">
                          {rows.map((p, idx) => (
                            <li
                              key={`${p.kind}-${p.value}-${idx}`}
                              className="py-1.5 flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <span className="font-mono font-medium">
                                  {p.other
                                    ? "Other places (>1,000)"
                                    : p.kind === "asn"
                                      ? `AS${p.value}${p.label ? ` · ${p.label}` : ""}`
                                      : p.value}
                                </span>
                                {(p.known?.length ?? 0) > 0 && (
                                  <span className="ml-2 inline-flex gap-1">
                                    {p.known?.map((k) => (
                                      <Badge key={k.id} variant="success">
                                        {k.label}
                                      </Badge>
                                    ))}
                                  </span>
                                )}
                              </div>
                              <span className="shrink-0 text-[var(--muted-fg)] tabular-nums">
                                {p.requests} ok · {p.refused} refused
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </TabsContent>

          <TabsContent value="incidents" className="space-y-3">
            {incidents.length === 0 ? (
              <p className="text-sm text-[var(--muted-fg)] py-4">
                No security incidents recorded for this key.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                <table className="stack-table w-full sm:min-w-[40rem] text-left text-sm" data-testid="key-incidents-table">
                  <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase text-[var(--muted-fg)]">
                    <tr>
                      <th className="px-3 py-2">Incident</th>
                      <th className="px-3 py-2">Severity</th>
                      <th className="px-3 py-2">State</th>
                      <th className="px-3 py-2">Rules</th>
                      <th className="px-3 py-2 text-right">Detections</th>
                      <th className="px-3 py-2">Last fired</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {incidents.map((inc) => (
                      <tr key={inc.id}>
                        <td data-label="Incident" className="px-3 py-2 font-medium">
                          <Link
                            to={`/incidents/${inc.id}`}
                            className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
                          >
                            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                            #{inc.id}
                          </Link>
                        </td>
                        <td data-label="Severity" className="px-3 py-2">
                          <Badge variant={severityBadgeVariant(inc.severity)}>
                            {severityLabel(inc.severity)}
                          </Badge>
                        </td>
                        <td data-label="State" className="px-3 py-2 text-xs">
                          <Badge variant={incidentStateBadge(inc).variant}>
                            {incidentStateBadge(inc).label}
                          </Badge>
                        </td>
                        <td data-label="Rules" className="px-3 py-2 text-xs">{rulesText(inc.rules)}</td>
                        <td data-label="Detections" className="px-3 py-2 text-right tabular-nums">
                          {inc.detection_count}
                        </td>
                        <td data-label="Last fired" className="px-3 py-2 text-xs text-[var(--muted-fg)]">
                          {formatDateTime(inc.last_fired_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TabsContent>

          <TabsContent value="rotations" className="space-y-3">
            {!rotations || rotations.rotations.length === 0 ? (
              <p className="text-sm text-[var(--muted-fg)] py-4">
                This key has not been rotated yet.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-[var(--border)]">
                <table className="stack-table w-full sm:min-w-[40rem] text-left text-sm" data-testid="rotations-table">
                  <thead className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase text-[var(--muted-fg)]">
                    <tr>
                      <th className="px-3 py-2">Rotated at</th>
                      <th className="px-3 py-2">Actor</th>
                      <th className="px-3 py-2">Grace period</th>
                      <th className="px-3 py-2">Old secret stopped</th>
                      <th className="px-3 py-2">Incident</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {rotations.rotations.map((rot, idx) => (
                      <tr key={`${rot.at}-${idx}`}>
                        <td data-label="Rotated at" className="px-3 py-2 text-xs">
                          {formatDateTime(rot.at)}
                        </td>
                        <td data-label="Actor" className="px-3 py-2 text-xs font-mono">{rot.actor}</td>
                        <td data-label="Grace period" className="px-3 py-2 text-xs">
                          {rot.grace_seconds === 0
                            ? "Immediate (0s)"
                            : formatDurationSeconds(rot.grace_seconds)}
                        </td>
                        <td data-label="Old secret stopped" className="px-3 py-2 text-xs text-[var(--muted-fg)]">
                          {formatDateTime(rot.old_secret_until)}
                        </td>
                        <td data-label="Incident" className="px-3 py-2 text-xs">
                          {rot.incident_id ? (
                            <Link
                              to={`/incidents/${rot.incident_id}`}
                              className="text-[var(--accent)] hover:underline"
                            >
                              Incident #{rot.incident_id}
                            </Link>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
