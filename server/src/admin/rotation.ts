// Replacing a key's secret. The key stays the same key, with its id, spend, policy and history (ADR 0002).
import { auditEntriesOf } from "../store/audit.ts";
import * as rows from "../store/keys.ts";
import { upstreamById } from "../store/upstreams.ts";
import { mint } from "../token/token.ts";
import { conflict, found, invalid, stored } from "./errors.ts";
import { confirmIncident, incidentForKey } from "./incidents.ts";
import { Key, liveNames, refuseCanary, shownKey, withSpend, type KeyRef } from "./keys.ts";
import { publishedKeyNow, retiredForMs } from "./published.ts";
import { encode, int64, object, time, type Infer } from "./schema.ts";
import { KeyRotation, KeyRotations, RotatedKey, RotateKeyRequest } from "./schemas.ts";
import type { Admin, Caller, Command } from "./service.ts";

export { KeyRotation, KeyRotations, RotatedKey, RotateKeyRequest };
type Rotated = Infer<typeof RotatedKey>;

// What the audit log holds of a rotation: no secret.
const RotationAudit = object("RotationAudit", { key: Key, grace_seconds: int64, previous_valid_until: time.optional });

const maxGraceSeconds = 30 * 24 * 60 * 60; // no grace outlasts the time that a retired secret is kept

// Gives a key a new secret, which is returned once, here. The old one works for the grace, if there is one. The key never
// has more than two that work, so a rotation during an earlier grace ends the older one at once.
export async function rotateKey(admin: Admin, caller: Caller, { id }: KeyRef, { grace_seconds: grace, incident_id }: Infer<typeof RotateKeyRequest>): Promise<Rotated> {
  if (grace < 0 || grace > maxGraceSeconds) throw invalid(`grace_seconds must be from 0 to ${maxGraceSeconds} (30 days): got ${grace}`);
  const rotated = await admin.command(caller, (c) => {
    const incident = incidentForKey(c.tx, incident_id, id);
    const out = rotate(admin, c, id, grace, incident_id);
    if (incident) confirmIncident(c, incident);
    return out;
  });
  admin.settling.wake();
  return (await showingSpend(admin, [rotated]))[0];
}

// Rotates one key as part of a command.
export function rotate({ options: { random } }: Admin, { tx, now, effects, audit }: Command, id: string, graceSeconds: number, incidentId: number): Rotated {
  const before = stored(`key ${id}`, () => rows.keyById(tx, id));
  if (before.status === "revoked") throw conflict(`key ${id} is revoked, so it cannot be rotated: create a new key`);
  refuseCanary(before);
  const names = liveNames(tx);
  const minted = mint("virtual key", id, random);
  const row = stored(`key ${id}`, () => rows.rotateKeySecret(tx, id, minted.hash, now, graceSeconds * 1000, retiredForMs));
  effects.change.keys.push(publishedKeyNow(tx, row));
  const key = shownKey(row, now, names);
  const previous_valid_until = graceSeconds > 0 ? now + graceSeconds * 1000 : undefined;
  const after = encode(RotationAudit, { key, grace_seconds: graceSeconds, previous_valid_until });
  audit({ action: "key.rotate", kind: "key", id, before: encode(Key, shownKey(before, now, names)), after, incidentId });
  const upstreamId = names.get(row.credentialId)?.upstreamId;
  const sdk_env = upstreamId === undefined ? "" : (found(() => upstreamById(tx, upstreamId))?.sdkEnv ?? "");
  return { key, secret: minted.reveal(), previous_valid_until, sdk_env };
}

// The keys also with what they have spent, which the audit log does not record.
export async function showingSpend(admin: Admin, rotated: Rotated[]): Promise<Rotated[]> {
  const keys = await withSpend(admin, rotated.map(({ key }) => key));
  return rotated.map((one, i) => ({ ...one, key: keys[i] }));
}

const maxRotations = 50;

export const listKeyRotations = (admin: Admin, caller: Caller, { id }: KeyRef): Infer<typeof KeyRotations> =>
  admin.read(caller, (tx) => {
    const { revokedAt } = stored(`key ${id}`, () => rows.keyById(tx, id));
    const entries = auditEntriesOf(tx, "key", id, "key.rotate");
    const rotations = entries.slice(0, maxRotations).map((entry, i) => {
      const graceSeconds = graceOf(entry.id, entry.afterJSON);
      // The next rotation retired the secret, whose hash is kept from then. A revocation only stopped it working.
      const until = Math.min(entry.ts + graceSeconds * 1000, entries[i - 1]?.ts ?? Infinity);
      return {
        at: entry.ts, actor: entry.actor, grace_seconds: graceSeconds, incident_id: entry.incidentId,
        old_secret_until: revokedAt === 0 ? until : Math.min(until, revokedAt), old_secret_kept_until: until + retiredForMs,
      };
    });
    return { key_id: id, rotations, total: entries.length };
  });

function graceOf(entryId: number, afterJSON: string): number {
  try {
    return (JSON.parse(afterJSON) as { grace_seconds?: number }).grace_seconds ?? 0;
  } catch (err) {
    throw new Error(`admin: audit entry ${entryId}: ${(err as Error).message}`, { cause: err });
  }
}
