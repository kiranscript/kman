import type { Event } from "../events/event.ts";
import { keyPage, type Alert } from "./alert.ts";

const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]; // the caller picks the method, so only these are named
const maxLabel = 64;

// The alert for the use of a disabled key. It says where the request came from and its method, never anything that the
// request said: the path is the caller's to write, so it stays out of what goes to a channel. held is how many uses there
// were since the last alert.
export function disabledKeyAlert({ keyId, clientIP, country, asn, asOrg, client, operation, time }: Event, keyName: string, held: number): Alert {
  const method = operation.split(" ", 1)[0];
  const evidence = [
    { label: "From", value: clientIP },
    { label: "Country", value: /^[A-Z]{2}$/.test(country) ? country : "" },
    { label: "ASN", value: asn === 0 ? "" : `AS${asn} ${clean(asOrg)}`.trimEnd() },
    { label: "Client", value: clean(client) },
    { label: "Method", value: methods.includes(method) ? method : "" },
    { label: "Held back", value: held === 0 ? "" : `${held} more uses since the last alert` },
  ];
  return { kind: "disabled_key", severity: "high", priority: true, title: "A disabled key was used", keyId, keyName, evidence: evidence.filter(({ value }) => value !== ""), commands: [keyPage(keyId)], time };
}

// One short line of printable text, of what a database file or a header held.
function clean(text: string): string {
  const letters = Array.from(text.replace(/\p{Cc}/gu, " ").split(/\p{White_Space}+/u).filter((word) => word !== "").join(" "));
  return letters.length > maxLabel ? `${letters.slice(0, maxLabel).join("")}…` : letters.join("");
}
