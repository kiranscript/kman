import type { Event } from "../events/event.ts";
import type { Canary } from "../store/canaries.ts";
import { keyPage, type Alert, type Fact } from "./alert.ts";

const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]; // the caller picks the method, so only these are named
export const maxLabel = 64;
export const maxPlanted = 200;

export type HeldBack = { uses: number; incident: number };

// The alert for the use of a disabled key or a canary. It says where the request came from and its method, never anything
// that the request said: the path is the caller's to write, so it stays out of what goes to a channel.
export function usedKeyAlert(
  { keyId, canary: isCanary, clientIP, country, asn, asOrg, client, operation, time }: Event,
  keyName: string,
  canary: Pick<Canary, "planted"> | undefined,
  held: HeldBack,
  incidentId: number,
): Alert {
  const method = operation.split(" ", 1)[0];
  const uses = held.uses === 0 ? "" : `${held.uses} more uses${held.incident !== 0 ? ` of incident #${held.incident}` : ""} since the last alert`;
  const evidence: Fact[] = [
    ...(canary && canary.planted !== "" ? [{ label: "Planted", value: cleanTo(canary.planted, maxPlanted) }] : []),
    { label: "From", value: clientIP },
    { label: "Country", value: usableCountry(country) },
    { label: "ASN", value: asn === 0 ? "" : `AS${asn} ${clean(asOrg)}`.trimEnd() },
    { label: "Client", value: clean(client) },
    { label: "Method", value: methods.includes(method) ? method : "" },
    { label: "Held back", value: uses },
  ].filter(({ value }) => value !== "");
  const commands = isCanary
    ? [
        `Key places: GET /admin/v1/keys/${keyId}/places`,
        "Dashboard: /ui/canaries (GET /admin/v1/canaries)",
        `Reset canary: POST /admin/v1/canaries/${keyId}/reset`,
      ]
    : [keyPage(keyId)];
  if (incidentId !== 0) commands.unshift(`Dashboard: /ui/incidents/${incidentId} (GET /admin/v1/incidents/${incidentId})`);
  return {
    kind: isCanary ? "canary" : "disabled_key",
    severity: isCanary ? "critical" : "high",
    priority: true,
    title: isCanary ? "A canary key was used" : "A disabled key was used",
    keyId,
    keyName,
    ...(incidentId !== 0 && { incidentId }),
    evidence,
    commands,
    time,
  };
}

export function disabledKeyAlert(event: Event, keyName: string, held: number): Alert {
  return usedKeyAlert(event, keyName, undefined, { uses: held, incident: 0 }, 0);
}

// What a canary's incident says of where it was planted.
export const plantedDetail = ({ planted }: Pick<Canary, "planted">): string => (planted === "" ? "" : `Planted: ${cleanTo(planted, maxPlanted)}`);

// An ISO 3166-1 alpha-2 country code, as GeoIP gives, or empty otherwise.
export const usableCountry = (country: string): string => (/^[A-Z]{2}$/.test(country) ? country : "");

// One short line of printable text, of what a database file or a header held.
export const clean = (text: string): string => cleanTo(text, maxLabel);

export function cleanTo(text: string, max: number): string {
  const letters = Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, " ").split(/\p{White_Space}+/u).filter((word) => word !== "").join(" "));
  return letters.length > max ? `${letters.slice(0, max).join("")}…` : letters.join("");
}
