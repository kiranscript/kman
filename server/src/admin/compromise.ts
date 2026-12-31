import * as rows from "../store/credentials.ts";
import { listKeys } from "../store/keys.ts";
import { upstreamById } from "../store/upstreams.ts";
import { stored } from "./errors.ts";
import { Credential, sealSecret, shownCredential } from "./credentials.ts";
import { confirmIncident, incidentForCredential } from "./incidents.ts";
import { publishedCredential, publishedUpstream } from "./published.ts";
import { credentialByRef, type Ref } from "./refs.ts";
import { rotate, showingSpend } from "./rotation.ts";
import { encode, type Infer } from "./schema.ts";
import { CompromiseCredentialRequest, CompromisedCredential } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { CompromiseCredentialRequest, CompromisedCredential };

// Answers a leaked credential in one transaction: replaces its secret, and gives every key on it that is not revoked a new
// one with no grace, since a leak is no time to leave an old secret working. The leaked secret must already be revoked at
// the provider, which nothing kman does reaches.
export async function compromiseCredential(admin: Admin, caller: Caller, { ref }: Ref, request: Infer<typeof CompromiseCredentialRequest>): Promise<Infer<typeof CompromisedCredential>> {
  const { secret: given, incident_id: incidentId } = request;
  const done = await admin.command(caller, (c) => {
    const { tx, now, effects, audit } = c;
    const before = credentialByRef(tx, ref);
    const incident = incidentForCredential(tx, incidentId, before.id);
    const upstream = upstreamById(tx, before.upstreamId);
    const sealed = sealSecret(admin, c, before.id, given, publishedUpstream(upstream).auth);
    const row = stored(`credential ${before.name}`, () => rows.updateCredential(tx, { ...before, ...sealed, rotatedAt: now }));
    effects.change.credentials.push(publishedCredential(row));
    const credential = shownCredential(row, upstream.name);
    const was = encode(Credential, shownCredential(before, upstream.name));
    audit({ action: "credential.compromise", kind: "credential", id: row.id, before: was, after: encode(Credential, credential), incidentId });
    const rotated_keys = listKeys(tx)
      .filter(({ credentialId, status }) => credentialId === row.id && status !== "revoked")
      .map(({ id }) => rotate(admin, c, id, 0, id === incident?.keyId ? incidentId : 0));
    if (incident) confirmIncident(c, incident);
    return { credential, rotated_keys };
  });
  admin.settling.wake();
  return { ...done, rotated_keys: await showingSpend(admin, done.rotated_keys) };
}
