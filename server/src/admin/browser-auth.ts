// Signing in to the dashboard: one operator with a password, set through a link that kman logs, and a session for each
// browser. A session's cookie and a link's token are 32 random bytes, of which kman keeps only the SHA-256.
import crypto from "node:crypto";
import { clientOf } from "../events/client.ts";
import * as store from "../store/browserauth.ts";
import type { Tx } from "../store/tx.ts";
import { AdminError, conflict, found } from "./errors.ts";
import { checkPassword, hashPassword, isPassword } from "./password.ts";
import { boolean, encode, int, object, oneOf, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller, Command } from "./service.ts";

const [minute, hour] = [60_000, 3_600_000];
const setupTokenLife = hour;
const idleLife = 12 * hour;
const sessionLife = 7 * 24 * hour;
export const rememberedLife = 30 * 24 * hour;
const confirmedFor = 5 * minute;
const cookiesTried = 8; // of those a browser sends under the session cookie's name

export const SetupToken = object("SetupToken", {
  id: string,
  token: string.omitempty, // only when it is made
  purpose: oneOf("setup", "reset"),
  created_at: time,
  expires_at: time,
});

export const BrowserSession = object("BrowserSession", {
  id: string,
  created_at: time,
  last_used_at: time,
  idle_until: time,
  expires_at: time,
  remembered: boolean,
  elevated_until: time.optional, // when the password was last confirmed, plus five minutes
  client: string,
  client_ip: string,
  current: boolean.omitempty,
});

// A browser that is signed in, and who its requests are from.
export type SignedIn = { readonly session: Infer<typeof BrowserSession>; readonly caller: Caller };
export type NewlySignedIn = SignedIn & { readonly cookie: string };

export type Client = { userAgent: string; clientIP: string };

// A sign-in that has to wait, after wrong passwords.
export class RateLimited extends AdminError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("rate_limited", `too many failed login attempts; retry after ${duration(retryAfterMs)}`);
    this.retryAfterMs = retryAfterMs;
  }
}

const noToken = () => new AdminError("unauthorized", "setup token is invalid, expired, or already used");
const sessionEnded = () => new AdminError("unauthorized", "dashboard session ended or invalid");
const noPassword = () => conflict("operator password is not configured; complete initial setup first");

const TokenAudit = object("TokenAudit", { id: string, purpose: string, expires_at: time, revoked_sessions: int.omitempty });
const SetupAudit = object("SetupAudit", { purpose: string, session_id: string, revoked_sessions: int.omitempty });
const SessionAudit = object("SessionAudit", { id: string, remembered: boolean.omitempty, client: string.omitempty, expires_at: time });
const ConfirmedAudit = object("ConfirmedAudit", { elevated_until: time });

export const needsSetup = ({ options }: Admin): boolean => !options.store.do(store.hasOperatorPassword);

// Makes the token of a link that sets the password. The one for a reset ends every session.
export async function createSetupToken(admin: Admin, caller: Caller, purpose: store.SetupPurpose): Promise<Infer<typeof SetupToken>> {
  const { secret, hash } = mint(admin);
  return admin.command(caller, ({ tx, now, audit }) => {
    if (purpose === "setup" && store.hasOperatorPassword(tx)) throw conflict("operator password is already configured");
    const revoked = purpose === "reset" ? store.revokeAllDashboardSessions(tx, now) : 0;
    store.deleteExpiredSetupTokens(tx, now);
    const token = store.createSetupToken(tx, hash, purpose, now, now + setupTokenLife);
    audit({ action: "dashboard.setup_token", kind: "setup_token", id: token.id, after: encode(TokenAudit, { id: token.id, purpose, expires_at: token.expiresAt, revoked_sessions: revoked }) });
    return shownToken(token, secret);
  });
}

export function checkSetupToken({ options }: Admin, secret: string): Infer<typeof SetupToken> {
  return shownToken(options.store.do((tx) => pendingToken(tx, secret, options.now())));
}

// Sets the password that a setup token is for, and signs in.
export async function completeSetup(admin: Admin, secret: string, password: string, client: Client): Promise<NewlySignedIn> {
  const { now, random, passwordCost } = admin.options;
  const { id } = admin.options.store.do((tx) => pendingToken(tx, secret, now()));
  checkPassword(password);
  const hashed = await hashPassword(password, random, passwordCost);
  const caller = operator(client);
  const signedIn = await admin.command(caller, (c) => {
    // Another request may have used it while the password was hashed.
    const token = found(() => store.consumeSetupToken(c.tx, id, c.now));
    if (!token || (token.purpose === "setup" && store.hasOperatorPassword(c.tx))) throw noToken();
    store.consumePendingSetupTokens(c.tx, c.now);
    store.setOperatorPassword(c.tx, hashed, c.now);
    const revoked = token.purpose === "reset" ? store.revokeAllDashboardSessions(c.tx, c.now) : 0;
    const session = newSession(admin, c, client, false);
    const after = encode(SetupAudit, { purpose: token.purpose, session_id: session.session.id, revoked_sessions: revoked });
    c.audit({ action: "dashboard.setup_complete", kind: "operator", id: "operator", after });
    return session;
  });
  admin.backoff.reset();
  return signedIn;
}

export async function signIn(admin: Admin, password: string, remember: boolean, client: Client): Promise<NewlySignedIn> {
  const caller = operator(client);
  const wrong = await wrongPassword(admin, caller, password, () => {});
  if (wrong) {
    await admin.command(caller, ({ audit }) => audit({ action: "dashboard.password_login_failed", kind: "operator", id: "operator" }));
    throw wrong;
  }
  admin.backoff.succeeded(client.clientIP);
  return admin.command(caller, (c) => {
    const signedIn = newSession(admin, c, client, remember);
    const { id, remembered, client: name, expires_at } = signedIn.session;
    c.audit({ action: "dashboard.password_login", kind: "dashboard_session", id, after: encode(SessionAudit, { id, remembered, client: name, expires_at }) });
    return signedIn;
  });
}

// The session that one of a browser's cookies is for, which its use renews.
export const checkSession = (admin: Admin, cookies: readonly string[], clientIP: string): SignedIn => sessionOf(admin, cookies, clientIP, true);

// The same, for a look that is no use.
export const peekSession = (admin: Admin, cookies: readonly string[], clientIP: string): SignedIn => sessionOf(admin, cookies, clientIP, false);

function sessionOf({ options }: Admin, cookies: readonly string[], clientIP: string, renew: boolean): SignedIn {
  for (const cookie of cookies.slice(0, cookiesTried)) {
    const hash = hashOf(cookie);
    if (!hash) continue;
    const row = options.store.do((tx) => {
      const now = options.now();
      const row = found(() => store.dashboardSessionByHash(tx, hash));
      if (!row || !isLive(row, now)) return undefined;
      return renew ? store.touchDashboardSession(tx, row.id, now, now + idleLife) : row;
    });
    if (row) return { session: shownSession(row), caller: { actor: "operator", clientIP } };
  }
  throw sessionEnded();
}

export async function signOut(admin: Admin, { session: { id }, caller }: SignedIn): Promise<void> {
  await admin.command(caller, ({ tx, now, audit }) => {
    if (found(() => store.revokeDashboardSession(tx, id, now))) audit({ action: "dashboard.logout", kind: "dashboard_session", id });
  });
}

// Confirms the password in a session, which changes that could lock the operator out ask for.
export async function stepUp(admin: Admin, { session: { id }, caller }: SignedIn, password: string): Promise<SignedIn> {
  const live = (tx: Tx, now: number) => {
    const row = found(() => store.dashboardSession(tx, id));
    if (!row || !isLive(row, now)) throw sessionEnded();
  };
  const wrong = await wrongPassword(admin, caller, password, live);
  if (wrong) throw wrong;
  const signedIn = await admin.command(caller, ({ tx, now, audit }) => {
    live(tx, now);
    const row = store.elevateDashboardSession(tx, id, now + confirmedFor);
    audit({ action: "dashboard.step_up", kind: "dashboard_session", id, after: encode(ConfirmedAudit, { elevated_until: row.elevatedUntil }) });
    return { session: shownSession(row), caller };
  });
  admin.backoff.succeeded(caller.clientIP);
  return signedIn;
}

// What a wrong password is refused with, or undefined for the right one. check runs first, in the transaction that reads
// the password's hash.
async function wrongPassword({ options, backoff }: Admin, { clientIP }: Caller, password: string, check: (tx: Tx, now: number) => void): Promise<AdminError | undefined> {
  const now = options.now();
  const wait = backoff.wait(clientIP, now);
  if (wait > 0) throw new RateLimited(wait);
  const hash = options.store.do((tx) => {
    check(tx, now);
    return found(() => store.operatorPassword(tx));
  });
  if (hash === undefined) throw noPassword();
  if (await isPassword(password, hash)) return undefined;
  backoff.failed(clientIP, now);
  return new AdminError("unauthorized", "invalid password");
}

function newSession(admin: Admin, { tx, now, caller }: Command, { userAgent, clientIP }: Client, remembered: boolean): NewlySignedIn {
  const { secret, hash } = mint(admin);
  store.deleteExpiredDashboardSessions(tx, now);
  const expiresAt = now + (remembered ? rememberedLife : sessionLife);
  const row = store.createDashboardSession(tx, { tokenHash: hash, createdAt: now, idleUntil: now + idleLife, expiresAt, remembered, client: clientOf(userAgent), clientIP });
  return { session: shownSession(row), caller, cookie: secret };
}

function pendingToken(tx: Tx, secret: string, now: number): store.SetupToken {
  const hash = hashOf(secret);
  const token = hash && found(() => store.setupTokenByHash(tx, hash));
  if (!token || token.consumedAt !== 0 || now >= token.expiresAt || (token.purpose === "setup" && store.hasOperatorPassword(tx))) throw noToken();
  return token;
}

const operator = ({ clientIP }: Client): Caller => ({ actor: "operator", clientIP });

const isLive = (row: store.DashboardSession, now: number) => row.revokedAt === 0 && now < row.expiresAt && now < row.idleUntil;

const shownToken = ({ id, purpose, createdAt, expiresAt }: store.SetupToken, token = ""): Infer<typeof SetupToken> => ({ id, token, purpose, created_at: createdAt, expires_at: expiresAt });

const shownSession = (s: store.DashboardSession): Infer<typeof BrowserSession> => ({
  id: s.id, created_at: s.createdAt, last_used_at: s.lastUsedAt, idle_until: s.idleUntil, expires_at: s.expiresAt, remembered: s.remembered === 1,
  elevated_until: s.elevatedUntil || undefined, client: s.client, client_ip: s.clientIP, current: false,
});

function mint({ options: { random = crypto.randomBytes } }: Admin): { secret: string; hash: Buffer } {
  const secret = Buffer.from(random(32)).toString("base64url");
  return { secret, hash: hashOf(secret)! };
}

// The hash of a secret of the form mint gives, and undefined for any other text.
function hashOf(secret: string): Buffer | undefined {
  const bytes = Buffer.from(secret, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === secret ? crypto.hash("sha256", bytes, "buffer") : undefined;
}

// A wait as Go writes one, such as 4m59.5s.
function duration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const [minutes, seconds] = [Math.floor(ms / minute), (ms % minute) / 1000];
  return `${minutes > 0 ? `${minutes}m` : ""}${seconds}s`;
}
