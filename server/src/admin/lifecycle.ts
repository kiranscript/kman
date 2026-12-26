// Disabling, enabling and revoking a key. Each holds from the next request.
import * as rows from "../store/keys.ts";
import { conflict, stored } from "./errors.ts";
import { confirmIncident, incidentForKey } from "./incidents.ts";
import { Key, liveNames, refuseCanary, shownKey, type KeyRef } from "./keys.ts";
import { publishedKeyNow } from "./published.ts";
import { encode, int64, object, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

export const ContainKeyRequest = object("ContainKeyRequest", {
  incident_id: int64.omitempty.doc(
    "The incident this is done for. It must exist, be about this key and be unresolved. The audit entry carries its id, so the incident's timeline shows the action. Disabling leaves the incident open; revoking resolves it as confirmed.",
  ),
});
type Contain = Infer<typeof ContainKeyRequest>;
type Shown = Infer<typeof Key>;

// Stops a key until it is enabled again.
export const disableKey = (admin: Admin, caller: Caller, { id }: KeyRef, { incident_id }: Contain): Promise<Shown> =>
  moveKey(admin, caller, id, "key.disable", { incidentId: incident_id }, (key, now) => {
    refuseCanary(key);
    if (key.status === "revoked") throw conflict(`key ${id} is revoked, so it cannot be disabled`);
    return key.status === "disabled" ? undefined : { status: "disabled", disabledAt: now };
  });

// Lets a disabled key work again. One past its expiry stays expired.
export const enableKey = (admin: Admin, caller: Caller, { id }: KeyRef): Promise<Shown> =>
  moveKey(admin, caller, id, "key.enable", {}, (key) => {
    refuseCanary(key);
    if (key.status === "revoked") throw conflict(`key ${id} is revoked, and a revoked key cannot be enabled: create a new key`);
    return key.status === "active" ? undefined : { status: "active", disabledAt: 0 };
  });

// Ends a key for good, a canary too. It is kept, so that the gateway can tell its holder that it is revoked, and its name is
// free again.
export const revokeKey = (admin: Admin, caller: Caller, { id }: KeyRef, { incident_id }: Contain): Promise<Shown> =>
  moveKey(admin, caller, id, "key.revoke", { incidentId: incident_id, resolves: true }, (key, now) => (key.status === "revoked" ? undefined : { status: "revoked", revokedAt: now }));

type Move = (key: rows.VirtualKey, now: number) => Partial<Pick<rows.VirtualKey, "status" | "disabledAt" | "revokedAt">> | undefined;

// Changes a key's status by what move answers, which is nothing when the key is already as asked. The incident it is done
// for may be resolved even then.
async function moveKey(admin: Admin, caller: Caller, id: string, action: string, { incidentId = 0, resolves = false }, move: Move): Promise<Shown> {
  return admin.command(caller, (c) => {
    const { tx, now, effects, audit } = c;
    const before = stored(`key ${id}`, () => rows.keyById(tx, id));
    const incident = incidentForKey(tx, incidentId, id);
    const changes = move(before, now);
    const names = liveNames(tx);
    const prior = shownKey(before, now, names);
    let key = prior;
    if (changes) {
      const row = rows.updateKey(tx, { ...before, ...changes });
      effects.change.keys.push(publishedKeyNow(tx, row));
      key = shownKey(row, now, names);
      audit({ action, kind: "key", id, before: encode(Key, prior), after: encode(Key, key), incidentId });
    }
    if (resolves && incident) confirmIncident(c, incident);
    return key;
  });
}
