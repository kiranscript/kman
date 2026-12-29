// How a request names an upstream, a credential or an alert channel, and what keeps the first two from being deleted.
import { channelById, channelByName, type AlertChannel } from "../store/alerts.ts";
import { credentialById, credentialByName, keysOnCredential, type Credential } from "../store/credentials.ts";
import type { Tx } from "../store/tx.ts";
import { upstreamById, upstreamByName, type Upstream } from "../store/upstreams.ts";
import { conflict, found, stored } from "./errors.ts";

export type Ref = { ref: string }; // a name or an id

// Refuses to delete what a virtual key that is not revoked uses, naming the first few keys so that the operator can act.
export function refuseIfKeysDepend(tx: Tx, credentialId: string, what: string): void {
  const keys = keysOnCredential(tx, credentialId);
  if (keys.length === 0) return;
  const named = keys.length > 5 ? [...keys.slice(0, 5), "..."] : keys;
  throw conflict(`${what} cannot be deleted: ${keys.length} virtual keys depend on it (${named.join(", ")}). Revoke them first`);
}

// The live upstream with this id, or else with this name.
export const upstreamByRef = (tx: Tx, ref: string): Upstream => found(() => upstreamById(tx, ref)) ?? stored(`upstream ${ref}`, () => upstreamByName(tx, ref));

// The same for a credential.
export const credentialByRef = (tx: Tx, ref: string): Credential => found(() => credentialById(tx, ref)) ?? stored(`credential ${ref}`, () => credentialByName(tx, ref));

// The same for an alert channel.
export const channelByRef = (tx: Tx, ref: string): AlertChannel => found(() => channelById(tx, ref)) ?? stored(`channel ${ref}`, () => channelByName(tx, ref));
