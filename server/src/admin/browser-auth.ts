// Signing in to the dashboard: one operator with a password, set through a link that kman logs, and a session for each
// browser. A session's cookie and a link's token are 32 random bytes, of which kman keeps only the SHA-256.
import crypto from "node:crypto";
import { clientOf } from "../events/client.ts";
import * as store from "../store/browserauth.ts";
import type { Tx } from "../store/tx.ts";
import { AdminError, conflict, found, stored } from "./errors.ts";
import { checkPassword, hashPassword, inTurn, isPassword, type PasswordHash } from "./password.ts";
import { array, boolean, encode, int, object, oneOf, string, time, type Infer } from "./schema.ts";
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

export const BrowserSessionList = object("BrowserSessionList", { sessions: array(BrowserSession) });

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

export class SessionEnded extends AdminError {
  constructor() {
    super("unauthorized", "dashboard session ended or invalid");
  }
}

const noToken = () => new AdminError("unauthorized", "setup token is invalid, expired, or already used");
const noPassword = () => conflict("operator password is not configured; complete initial setup first");

const TokenAudit = object("TokenAudit", { id: string, purpose: string, expires_at: time, revoked_sessions: int.omitempty });
const SetupAudit = object("SetupAudit", { purpose: string, session_id: string, revoked_sessions: int.omitempty });
const SessionAudit = object("SessionAudit", { id: string, remembered: boolean.omitempty, client: string.omitempty, expires_at: time });
const ConfirmedAudit = object("ConfirmedAudit", { elevated_until: time });
const RevokedAudit = object("RevokedAudit", { revoked: int });
const PasswordAudit = object("PasswordAudit", { revoked_other_sessions: int });

export const needsSetup = ({ options }: Admin): boolean => !options.store.do(store.hasOperatorPassword);

// Makes the token of a link that sets the password. The one for a reset ends every session.
export async function createSetupToken(admin: Admin, caller: Caller, purpose: store.SetupPurpose): Promise<Infer<typeof SetupToken>> {
  const { secret, hash } = mint(admin);
  let ended: string[] = [];
  const made = await admin.command(caller, ({ tx, now, audit }) => {
    if (purpose === "setup" && store.hasOperatorPassword(tx)) throw conflict("operator password is already configured");
    if (purpose === "reset") ended = store.revokeAllDashboardSessions(tx, now);
    store.deleteExpiredSetupTokens(tx, now);
    const token = store.createSetupToken(tx, hash, purpose, now, now + setupTokenLife);
    audit({ action: "dashboard.setup_token", kind: "setup_token", id: token.id, after: encode(TokenAudit, { id: token.id, purpose, expires_at: token.expiresAt, revoked_sessions: ended.length }) });
    return shownToken(token, secret);
  });
  admin.sessionEnds.end(ended);
  return made;
}

export function checkSetupToken({ options }: Admin, secret: string): Infer<typeof SetupToken> {
  return shownToken(options.store.do((tx) => pendingToken(tx, secret, options.now())));
}

// Sets the password that a setup token is for, and signs in.
export async function completeSetup(admin: Admin, secret: string, password: string, client: Client): Promise<NewlySignedIn> {
  const { now } = admin.options;
  const { id } = admin.options.store.do((tx) => pendingToken(tx, secret, now()));
  checkPassword(password);
  const hashed = await newHash(admin, password);
  const caller = operator(client);
  let ended: string[] = [];
  const signedIn = await admin.command(caller, (c) => {
    // Another request may have used it while the password was hashed.
    const token = found(() => store.consumeSetupToken(c.tx, id, c.now));
    if (!token || (token.purpose === "setup" && store.hasOperatorPassword(c.tx))) throw noToken();
    store.consumePendingSetupTokens(c.tx, c.now);
    store.setOperatorPassword(c.tx, hashed, c.now);
    if (token.purpose === "reset") ended = store.revokeAllDashboardSessions(c.tx, c.now);
    const session = newSession(admin, c, client, false);
    const after = encode(SetupAudit, { purpose: token.purpose, session_id: session.session.id, revoked_sessions: ended.length });
    c.audit({ action: "dashboard.setup_complete", kind: "operator", id: "operator", after });
    return session;
  });
  admin.sessionEnds.end(ended);
  admin.backoff.reset();
  return signedIn;
}

export async function signIn(admin: Admin, password: string, remember: boolean, client: Client): Promise<NewlySignedIn> {
  const caller = operator(client);
  const wrong = await wrongPassword(admin, caller, password, "invalid password");
  if (wrong) {
    await admin.command(caller, ({ audit }) => audit({ action: "dashboard.password_login_failed", kind: "operator", id: "operator" }));
    throw wrong;
  }
  admin.backoff.succeeded(client.clientIP);
  return startSession(admin, "dashboard.password_login", client, remember);
}

export async function demoSession(admin: Admin, client: Client): Promise<NewlySignedIn> {
  if (!admin.options.demo) throw new AdminError("not_found", "demo mode is not enabled");
  return startSession(admin, "dashboard.demo_login", client, false);
}

const startSession = (admin: Admin, action: string, client: Client, remember: boolean): Promise<NewlySignedIn> =>
  admin.command(operator(client), (c) => {
    const signedIn = newSession(admin, c, client, remember);
    const { id, remembered, client: name, expires_at } = signedIn.session;
    c.audit({ action, kind: "dashboard_session", id, after: encode(SessionAudit, { id, remembered, client: name, expires_at }) });
    return signedIn;
  });

// The session that one of a browser's cookies is for, which its use renews.
export const checkSession = (admin: Admin, cookies: readonly string[], clientIP: string): SignedIn => sessionOf(admin, cookies, clientIP, true);

// The same, for a look that is no use.
export const peekSession = (admin: Admin, cookies: readonly string[], clientIP: string): SignedIn => sessionOf(admin, cookies, clientIP, false);

function sessionOf({ options, sessionEnds }: Admin, cookies: readonly string[], clientIP: string, renew: boolean): SignedIn {
  for (const cookie of cookies.slice(0, cookiesTried)) {
    const hash = hashOf(cookie);
    if (!hash) continue;
    const row = options.store.do((tx) => {
      const now = options.now();
      const row = found(() => store.dashboardSessionByHash(tx, hash));
      if (!row) return undefined;
      if (!isLive(row, now)) return row.id;
      return renew ? store.touchDashboardSession(tx, row.id, now, now + idleLife) : row;
    });
    if (typeof row === "string") sessionEnds.end([row]);
    else if (row) return { session: shownSession(row), caller: { actor: "operator", clientIP } };
  }
  throw new SessionEnded();
}

export async function signOut(admin: Admin, { session: { id }, caller }: SignedIn): Promise<void> {
  await admin.command(caller, ({ tx, now, audit }) => {
    if (found(() => store.revokeDashboardSession(tx, id, now))) audit({ action: "dashboard.logout", kind: "dashboard_session", id });
  });
  admin.sessionEnds.end([id]);
}

export function listSessions(admin: Admin, { session, caller }: SignedIn): Infer<typeof BrowserSessionList> {
  const rows = admin.read(caller, (tx) => store.listDashboardSessions(tx, admin.options.now()));
  return { sessions: rows.map((row) => ({ ...shownSession(row), current: row.id === session.id })) };
}

export async function revokeSession(admin: Admin, caller: Caller, id: string): Promise<Infer<typeof BrowserSession>> {
  const revoked = await admin.command(caller, ({ tx, now, audit }) => {
    const row = stored(`dashboard session ${id}`, () => store.revokeDashboardSession(tx, id, now));
    audit({ action: "dashboard.session_revoke", kind: "dashboard_session", id });
    return shownSession(row);
  });
  admin.sessionEnds.end([id]);
  return revoked;
}

// Returns how many there were, the caller's among them.
export async function revokeAllSessions(admin: Admin, caller: Caller): Promise<number> {
  const ended = await admin.command(caller, ({ tx, now, audit }) => {
    const ids = store.revokeAllDashboardSessions(tx, now);
    audit({ action: "dashboard.session_revoke_all", kind: "dashboard_session", id: "all", after: encode(RevokedAudit, { revoked: ids.length }) });
    return ids;
  });
  admin.sessionEnds.end(ended);
  return ended.length;
}

// Confirms the password in a session, which changes that could lock the operator out ask for.
export async function stepUp(admin: Admin, { session: { id }, caller }: SignedIn, password: string): Promise<SignedIn> {
  const wrong = await wrongPassword(admin, caller, password, "invalid password", id);
  if (wrong) throw wrong;
  const signedIn = await admin.command(caller, ({ tx, now, audit }) => {
    checkLive(tx, id, now);
    const row = store.elevateDashboardSession(tx, id, now + confirmedFor);
    audit({ action: "dashboard.step_up", kind: "dashboard_session", id, after: encode(ConfirmedAudit, { elevated_until: row.elevatedUntil }) });
    return { session: shownSession(row), caller };
  });
  admin.backoff.succeeded(caller.clientIP);
  return signedIn;
}

// Replaces the password, and ends every session but this one.
export async function changePassword(admin: Admin, { session: { id }, caller }: SignedIn, current: string, next: string): Promise<void> {
  checkPassword(next);
  const wrong = await wrongPassword(admin, caller, current, "current password is incorrect", id);
  if (wrong) throw wrong;
  const hashed = await newHash(admin, next);
  const ended = await admin.command(caller, ({ tx, now, audit }) => {
    checkLive(tx, id, now);
    store.setOperatorPassword(tx, hashed, now);
    const others = store.revokeOtherDashboardSessions(tx, id, now);
    store.consumePendingSetupTokens(tx, now);
    audit({ action: "dashboard.password_change", kind: "operator", id: "operator", after: encode(PasswordAudit, { revoked_other_sessions: others.length }) });
    return others;
  });
  admin.backoff.succeeded(caller.clientIP);
  admin.sessionEnds.end(ended);
}

function checkLive(tx: Tx, sessionId: string, now: number): void {
  const row = found(() => store.dashboardSession(tx, sessionId));
  if (!row || !isLive(row, now)) throw new SessionEnded();
}

const newHash = ({ options: { random, passwordCost } }: Admin, password: string): Promise<PasswordHash> => inTurn(() => hashPassword(password, random, passwordCost));

// What a wrong password is refused with, or undefined for the right one. When it is given in a session, that has to be
// live. Of many at once, each waits for what became of the one before it, so that they get no more tries.
const wrongPassword = ({ options, backoff }: Admin, { clientIP }: Caller, password: string, message: string, sessionId?: string): Promise<AdminError | undefined> =>
  inTurn(async () => {
    const now = options.now();
    const wait = backoff.wait(clientIP, now);
    if (wait > 0) throw new RateLimited(wait);
    const hash = options.store.do((tx) => {
      if (sessionId !== undefined) checkLive(tx, sessionId, now);
      return found(() => store.operatorPassword(tx));
    });
    if (hash === undefined) throw noPassword();
    if (await isPassword(password, hash)) return undefined;
    backoff.failed(clientIP, now);
    return new AdminError("unauthorized", message);
  });

function newSession(admin: Admin, { tx, now, caller }: Command, { userAgent, clientIP }: Client, remembered: boolean): NewlySignedIn {
  const { secret, hash } = mint(admin);
  admin.sessionEnds.end(store.deleteExpiredDashboardSessions(tx, now)); // they are over, whatever becomes of this one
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
