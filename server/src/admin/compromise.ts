import * as rows from "../store/credentials.ts";
import { listKeys } from "../store/keys.ts";
import { upstreamById } from "../store/upstreams.ts";
import { stored } from "./errors.ts";
import { Credential, sealSecret, shownCredential } from "./credentials.ts";
import { confirmIncident, incidentForCredential } from "./incidents.ts";
import { publishedCredential, publishedUpstream } from "./published.ts";
import { credentialByRef, type Ref } from "./refs.ts";
import { rotate, RotatedKey, withSpend } from "./rotation.ts";
import { array, encode, int64, object, secret, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

export const CompromiseCredentialRequest = object("CompromiseCredentialRequest", {
  secret: secret.doc("The new real secret, made at the provider after the leaked one was revoked there. kman seals it and never shows it again."),
  incident_id: int64.omitempty.doc(
    "The incident this is done for. It must exist, be unresolved and be about a key on this credential. The compromise and that key's rotation are audited with its id, and it is resolved as confirmed.",
  ),
});

export const CompromisedCredential = object("CompromisedCredential", {
  credential: Credential,
  rotated_keys: array(RotatedKey).doc("Every virtual key on the credential that was not revoked, oldest first, with its new secret, shown only this once. Each is an app that needs its new key."),
});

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
  return { ...done, rotated_keys: done.rotated_keys.map((rotated) => withSpend(admin, rotated)) };
}
