import * as tokens from "../store/admintokens.ts";
import { mint, parse, sameHash } from "../token/token.ts";
import { AdminError, checkName, conflict, found, stored } from "./errors.ts";
import { array, boolean, encode, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

export const Whoami = object("Whoami", {
  actor: string.doc("The name of the admin token the request was made with."),
  dashboard_served: boolean.omitempty.doc("This server also serves the embedded web dashboard."),
});

export const AdminToken = object("AdminToken", {
  name: string.doc("The token's name, which is the actor of every change made with it."),
  created_at: time,
  last_used_at: time.optional.doc("When the token last authenticated a request, to the minute. Absent if never."),
  revoked_at: time.optional.doc("When the token was revoked. Absent while it is live."),
});

export const CreatedAdminToken = object("CreatedAdminToken", {
  token: AdminToken,
  secret: string.doc("The token itself (kma_...). kman keeps only its hash, so it is shown only this once."),
});

export const AdminTokenList = object("AdminTokenList", { tokens: array(AdminToken) });

export const CreateAdminTokenRequest = object("CreateAdminTokenRequest", {
  name: string.doc("1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit. A revoked token's name stays taken."),
});

export type AdminTokenRef = { name: string };

const touchEveryMs = 60_000; // how old a token's last use may get before a new one is recorded, so that most requests write nothing

// The caller an admin token's secret is for. It asks the store every time, so a token that is revoked or rotated is refused
// from the next request on. What is wrong with any other secret is not said.
export function authenticate({ options: { store, now } }: Admin, secret: string): string {
  const refused = () => new AdminError("unauthorized", "the admin token is unknown or revoked");
  const token = parse(secret);
  if (token.kind !== "admin token") throw refused();
  const { hash } = token;
  return store.do((tx) => {
    const row = found(() => tokens.adminTokenByHash(tx, hash));
    if (!row || row.revokedAt !== 0 || !sameHash(row.hash, hash)) throw refused();
    const at = now();
    if (at - row.lastUsedAt >= touchEveryMs) tokens.touchAdminToken(tx, row.name, at);
    return row.name;
  });
}

export const whoami = ({ options: { dashboardServed } }: Admin, { actor }: Caller): Infer<typeof Whoami> => ({ actor, dashboard_served: dashboardServed });

export async function createAdminToken(admin: Admin, caller: Caller, { name }: Infer<typeof CreateAdminTokenRequest>): Promise<Infer<typeof CreatedAdminToken>> {
  checkName("admin token", name);
  const minted = mint("admin token", "", admin.options.random);
  return admin.command(caller, ({ tx, now, audit }) => {
    const token = shown(stored(`admin token ${name}`, () => tokens.createAdminToken(tx, name, minted.hash, now)));
    audit({ action: "admin_token.create", kind: "admin_token", id: name, after: encode(AdminToken, token) });
    return { token, secret: minted.reveal() };
  });
}

// Every token, live or revoked, by name.
export const listAdminTokens = (admin: Admin, caller: Caller): Infer<typeof AdminTokenList> => ({ tokens: admin.read(caller, tokens.listAdminTokens).map(shown) });

// Gives a live token a new secret. The old one stops working at once; the name, and so the actor, stays.
export async function rotateAdminToken(admin: Admin, caller: Caller, { name }: AdminTokenRef): Promise<Infer<typeof CreatedAdminToken>> {
  const minted = mint("admin token", "", admin.options.random);
  return admin.command(caller, ({ tx, audit }) => {
    const token = shown(stored(`live admin token ${name}`, () => tokens.rotateAdminToken(tx, name, minted.hash)));
    audit({ action: "admin_token.rotate", kind: "admin_token", id: name });
    return { token, secret: minted.reveal() };
  });
}

// The last live token can't be revoked: nothing could manage the install after it.
export async function revokeAdminToken(admin: Admin, caller: Caller, { name }: AdminTokenRef): Promise<Infer<typeof AdminToken>> {
  return admin.command(caller, ({ tx, now, audit }) => {
    const live = tokens.listAdminTokens(tx).filter(({ revokedAt }) => revokedAt === 0);
    if (live.length === 1 && live[0].name === name) throw conflict(`${name} is the last live admin token: create another before revoking it`);
    const token = shown(stored(`live admin token ${name}`, () => tokens.revokeAdminToken(tx, name, now)));
    audit({ action: "admin_token.revoke", kind: "admin_token", id: name });
    return token;
  });
}

const shown = ({ name, createdAt, lastUsedAt, revokedAt }: tokens.AdminToken): Infer<typeof AdminToken> => ({
  name, created_at: createdAt,
  last_used_at: lastUsedAt || undefined,
  revoked_at: revokedAt || undefined,
});
