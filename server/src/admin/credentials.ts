import type { Auth } from "../registry/spec.ts";
import * as rows from "../store/credentials.ts";
import { newId } from "../store/ids.ts";
import { upstreamById, type Upstream } from "../store/upstreams.ts";
import { decodeUTF8 } from "../token/json.ts";
import { checkName, hasControl, invalid, stored } from "./errors.ts";
import { publishedCredential, publishedUpstream } from "./published.ts";
import { credentialByRef, refuseIfKeysDepend, upstreamByRef, type Ref } from "./refs.ts";
import { encode, object, secret, string, time, type Infer, type Secret } from "./schema.ts";
import type { Admin, Caller, Command } from "./service.ts";

// It never holds the secret: nothing does, after it is entered.
export const Credential = object("Credential", {
  id: string,
  name: string,
  upstream_id: string,
  upstream: string.doc("The upstream's name."),
  last4: string.omitempty.doc("The end of the secret, to tell credentials apart. Absent for a secret too short to show any of."),
  created_at: time,
  rotated_at: time.optional.doc("When the secret was last replaced."),
});
type Shown = Infer<typeof Credential>;

const secretDoc = "The real secret. kman seals it and never shows it again. For basic auth without a username, the whole user:password.";

export const AddCredentialRequest = object("AddCredentialRequest", {
  name: string.doc("1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit, unique among credentials not deleted."),
  upstream: string.doc("The upstream's name or id."),
  secret: secret.doc(secretDoc),
});

// The credential that an upstream is added with.
export const NewCredential = object("NewCredential", { name: string.omitempty.doc("Defaults to the upstream's name."), secret: secret.doc(secretDoc) });

export const CredentialUpdate = object("CredentialUpdate", {
  name: string.optional.doc("A new name."),
  secret: secret.optional.doc("A new secret, which overwrites the old one. The credential keeps its id, so virtual keys on it are not touched."),
});

const maxSecret = 16 << 10; // bytes
const minForLast4 = 16; // any shorter, and the last four would give away too much of it

export async function addCredential(admin: Admin, caller: Caller, request: Infer<typeof AddCredentialRequest>): Promise<Shown> {
  checkName("credential", request.name);
  return admin.command(caller, (c) => newCredential(admin, c, upstreamByRef(c.tx, request.upstream), request.name, request.secret));
}

// Seals a secret and adds it, as part of a command.
export function newCredential(admin: Admin, c: Command, upstream: Upstream, name: string, given: Secret): Shown {
  const id = newId("cr_");
  const sealed = sealSecret(admin, c, id, given, publishedUpstream(upstream).auth);
  const row = stored(`credential ${name}`, () => rows.createCredential(c.tx, { id, upstreamId: upstream.id, name, ...sealed, createdAt: c.now }));
  c.effects.change.credentials.push(publishedCredential(row));
  const credential = shownCredential(row, upstream.name);
  c.audit({ action: "credential.create", kind: "credential", id, after: encode(Credential, credential) });
  return credential;
}

// Checks a secret, seals it under the credential's id, and has it sent to the gateway thread once the command commits. The
// bytes sent are opened from what is stored, so a credential that would not open is never written.
export function sealSecret({ options: { vault } }: Admin, { effects }: Command, id: string, given: Secret, auth: Auth): Pick<rows.Credential, "ciphertext" | "nonce" | "dataKeyId" | "last4"> {
  const plain = Buffer.from(given.reveal());
  try {
    checkSecret(given.reveal(), plain.length, auth);
    const { ciphertext, nonce, dataKeyId } = vault.seal(id, plain);
    effects.secrets.push([id, vault.open(id, { ciphertext, nonce, dataKeyId })]);
    return { ciphertext, nonce, dataKeyId, last4: plain.length < minForLast4 ? "" : decodeUTF8(plain.subarray(-4)) };
  } finally {
    plain.fill(0);
  }
}

// The message never quotes the secret.
function checkSecret(text: string, size: number, { style, basicUsername }: Auth): void {
  if (text === "") throw invalid("no secret given");
  if (size > maxSecret) throw invalid(`the secret is over ${maxSecret} bytes`);
  if (hasControl(text)) throw invalid("the secret holds a control character, such as a line break");
  if (style === "basic" && basicUsername === "" && text.indexOf(":") < 1) throw invalid("this upstream uses basic auth with no username, so the secret must be user:password");
}

// Renames a credential, replaces its secret, or both.
export async function updateCredential(admin: Admin, caller: Caller, { ref }: Ref, update: Infer<typeof CredentialUpdate>): Promise<Shown> {
  const { name, secret: given } = update;
  if (name === undefined && given === undefined) throw invalid("give a new name or a new secret");
  if (name !== undefined) checkName("credential", name);
  return admin.command(caller, (c) => {
    const before = credentialByRef(c.tx, ref);
    const upstream = upstreamById(c.tx, before.upstreamId);
    const wanted: rows.Credential = { ...before, name: name ?? before.name };
    if (given) Object.assign(wanted, sealSecret(admin, c, before.id, given, publishedUpstream(upstream).auth), { rotatedAt: c.now });
    else if (wanted.name === before.name) return shownCredential(before, upstream.name);
    const row = stored(`credential ${wanted.name}`, () => rows.updateCredential(c.tx, wanted));
    c.effects.change.credentials.push(publishedCredential(row));
    const credential = shownCredential(row, upstream.name);
    c.audit({ action: "credential.update", kind: "credential", id: row.id, before: encode(Credential, shownCredential(before, upstream.name)), after: encode(Credential, credential) });
    return credential;
  });
}

// Deletes a credential and wipes its secret, unless a virtual key that is not revoked depends on it.
export async function removeCredential(admin: Admin, caller: Caller, { ref }: Ref): Promise<Shown> {
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const row = credentialByRef(tx, ref);
    refuseIfKeysDepend(tx, row.id, `credential ${row.name}`);
    const credential = shownCredential(row, upstreamById(tx, row.upstreamId).name);
    rows.deleteCredential(tx, row.id, now);
    effects.change.deletedCredentials.push(row.id);
    audit({ action: "credential.delete", kind: "credential", id: row.id, before: encode(Credential, credential) });
    return credential;
  });
}

export const shownCredential = (row: rows.Credential, upstream: string): Shown => ({
  id: row.id, name: row.name, upstream_id: row.upstreamId, upstream, last4: row.last4, created_at: row.createdAt,
  rotated_at: row.rotatedAt || undefined,
});
