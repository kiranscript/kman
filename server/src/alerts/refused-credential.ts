import type { Event } from "../events/event.ts";
import { listCredentials } from "../store/credentials.ts";
import { found } from "../store/errors.ts";
import type { Tx } from "../store/tx.ts";
import { upstreamById } from "../store/upstreams.ts";
import type { Alert } from "./alert.ts";

// A provider that answers 401 to what kman forwarded has refused kman's own credential: it was revoked or has expired
// there, and every key on that upstream fails.
export const refusesCredential = ({ kind, status, upstreamId, blockedCode }: Event) => kind === "request" && status === 401 && upstreamId !== "" && blockedCode === "";

// The warning, which names the upstream and its credentials, or undefined for an upstream that kman no longer holds. held is
// how many refusals there were since the last alert.
export function refusedCredentialAlert(tx: Tx, { upstreamId, keyId }: Event, now: number, held: number): Alert | undefined {
  const upstream = found(() => upstreamById(tx, upstreamId));
  if (!upstream) return undefined;
  const names = listCredentials(tx).filter((credential) => credential.upstreamId === upstreamId).map(({ name }) => name);
  return {
    kind: "credential_refused", severity: "high", warning: true, time: now, title: `${upstream.name} refused kman's credential`,
    evidence: [
      { label: "Upstream", value: upstream.name }, { label: "Credential", value: names.join(", ") }, { label: "Answered", value: "401 Unauthorized" },
      ...(keyId === "" ? [] : [{ label: "Request by key", value: keyId }]),
      ...(held === 0 ? [] : [{ label: "Held back", value: `${held} more refusals since the last alert` }]),
    ],
    commands: [`Dashboard: /ui/upstreams (GET /admin/v1/upstreams/${upstream.name})`, ...names.slice(0, 1).map((name) => `Update credential secret: PATCH /admin/v1/credentials/${name}`)],
  };
}
