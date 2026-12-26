import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { bench, start, type Bench } from "../../testing/admin.ts";
import { checkSession, checkSetupToken, completeSetup, createSetupToken, needsSetup, peekSession, signIn, signOut, stepUp, type Client } from "./browser-auth.ts";

const [second, minute, hour, day] = [1000, 60_000, 3_600_000, 86_400_000];
const password = "correct-horse-battery";
const browser: Client = { userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0", clientIP: "192.0.2.7" };
const setup = { actor: "system:setup", clientIP: "" };
const noToken = { code: "unauthorized", message: "setup token is invalid, expired, or already used" };
const ended = { code: "unauthorized", message: "dashboard session ended or invalid" };
const cheap = { passwordCost: { passes: 1, memory: 8 } };

async function setUp(t: TestContext): Promise<Bench & { cookie: string }> {
  const b = await bench(t, cheap);
  const { token } = await createSetupToken(b.admin, setup, "setup");
  return { ...b, cookie: (await completeSetup(b.admin, token, password, browser)).cookie };
}

test("a setup token makes the first password once, and signs in", async (t) => {
  const { admin, audit, clock } = await bench(t, cheap);
  assert.equal(needsSetup(admin), true);
  const { token, ...rest } = await createSetupToken(admin, setup, "setup");
  assert.match(token, /^[\w-]{43}$/);
  assert.deepEqual(rest, { id: rest.id, purpose: "setup", created_at: start, expires_at: start + hour });
  assert.deepEqual(checkSetupToken(admin, token), { ...rest, token: "" });
  await assert.rejects(completeSetup(admin, token, "short", browser), { code: "invalid" });
  clock.now += second;
  const { cookie, session, caller } = await completeSetup(admin, token, password, browser);
  assert.match(cookie, /^[\w-]{43}$/);
  assert.deepEqual(caller, { actor: "operator", clientIP: "192.0.2.7" });
  assert.deepEqual(session, {
    id: session.id, created_at: clock.now, last_used_at: clock.now, idle_until: clock.now + 12 * hour, expires_at: clock.now + 7 * day, remembered: false,
    elevated_until: undefined, client: "mozilla/5", client_ip: "192.0.2.7", current: false,
  });
  assert.equal(needsSetup(admin), false);
  assert.throws(() => checkSetupToken(admin, token), noToken);
  await assert.rejects(completeSetup(admin, token, password, browser), noToken);
  await assert.rejects(createSetupToken(admin, setup, "setup"), { code: "conflict", message: "operator password is already configured" });
  assert.deepEqual(
    audit().map((e) => [e.actor, e.clientIP, e.action, e.targetKind, e.targetId, e.afterJSON]),
    [
      ["system:setup", "", "dashboard.setup_token", "setup_token", rest.id, `{"id":"${rest.id}","purpose":"setup","expires_at":"2026-11-24T10:30:00Z"}`],
      ["operator", "192.0.2.7", "dashboard.setup_complete", "operator", "operator", `{"purpose":"setup","session_id":"${session.id}"}`],
    ],
  );
});

test("only a setup token that is pending is accepted", async (t) => {
  const { admin, clock } = await bench(t, cheap);
  const { token: first } = await createSetupToken(admin, setup, "setup");
  const { token: second } = await createSetupToken(admin, setup, "setup");
  const alike = first.slice(0, -1) + String.fromCharCode(first.charCodeAt(42) + 1); // differs in the bits base64 leaves over
  for (const bad of ["", "nope", alike, `${first}\n`]) assert.throws(() => checkSetupToken(admin, bad), noToken);
  await completeSetup(admin, second, password, browser);
  assert.throws(() => checkSetupToken(admin, first), noToken); // the password it would make is there
  const late = await bench(t, cheap);
  const { token } = await createSetupToken(late.admin, setup, "setup");
  late.clock.now += hour;
  await assert.rejects(completeSetup(late.admin, token, password, browser), noToken);
  assert.equal(clock.now, start);
});

test("two setups at once with one token make one password", async (t) => {
  const { admin, audit } = await bench(t, cheap);
  const { token } = await createSetupToken(admin, setup, "setup");
  const done = await Promise.allSettled([completeSetup(admin, token, password, browser), completeSetup(admin, token, "another-password", browser)]);
  assert.deepEqual(done.map(({ status }) => status), ["fulfilled", "rejected"]);
  assert.equal(audit().length, 2);
});

test("a reset ends every session, and its token replaces the password", async (t) => {
  const { admin, cookie, audit } = await setUp(t);
  const { token } = await createSetupToken(admin, { actor: "system:reset", clientIP: "" }, "reset");
  assert.throws(() => checkSession(admin, [cookie], ""), ended);
  assert.match(audit().at(-1)!.afterJSON, /"purpose":"reset",.*"revoked_sessions":1\}$/);
  await completeSetup(admin, token, "a-new-password", browser);
  await assert.rejects(signIn(admin, password, false, browser), { message: "invalid password" });
  await signIn(admin, "a-new-password", false, browser);
});

test("a password signs in, for a week or for 30 days", async (t) => {
  const none = await bench(t, cheap);
  await assert.rejects(signIn(none.admin, password, false, browser), { code: "conflict", message: "operator password is not configured; complete initial setup first" });
  const { admin, audit } = await setUp(t);
  const { session } = await signIn(admin, password, false, browser);
  assert.equal(session.expires_at, start + 7 * day);
  assert.equal(audit().at(-1)!.afterJSON, `{"id":"${session.id}","client":"mozilla/5","expires_at":"2026-12-01T09:30:00Z"}`);
  const remembered = await signIn(admin, password, true, { userAgent: "", clientIP: "" });
  assert.deepEqual([remembered.session.remembered, remembered.session.expires_at], [true, start + 30 * day]);
  assert.deepEqual([audit().at(-1)!.action, audit().at(-1)!.targetKind, audit().at(-1)!.targetId], ["dashboard.password_login", "dashboard_session", remembered.session.id]);
});

test("wrong passwords are recorded, and make the next one wait", async (t) => {
  const { admin, audit, clock, cookie } = await setUp(t);
  const wrong = () => signIn(admin, "not-the-password", false, browser);
  for (let i = 0; i < 3; i++) await assert.rejects(wrong(), { code: "unauthorized", message: "invalid password" });
  assert.deepEqual(audit().slice(-3).map((e) => [e.action, e.clientIP]), Array(3).fill(["dashboard.password_login_failed", "192.0.2.7"]));
  const wait = { code: "rate_limited", message: "too many failed login attempts; retry after 1s", retryAfterMs: second };
  await assert.rejects(signIn(admin, password, false, browser), wait);
  await assert.rejects(stepUp(admin, checkSession(admin, [cookie], "192.0.2.9"), password), wait); // the right one too
  assert.equal(audit().length, 5);
  clock.now += 400;
  await assert.rejects(wrong(), { message: "too many failed login attempts; retry after 600ms" });
  clock.now += 600;
  await assert.rejects(wrong(), { message: "invalid password" });
  clock.now += 2 * second;
  await signIn(admin, password, false, browser);
  await assert.rejects(wrong(), { message: "invalid password" }); // counted from the start again
});

test("a session is renewed by use, and ends when idle, at its end and at a sign-out", async (t) => {
  const { admin, cookie, clock, audit } = await setUp(t);
  clock.now += 11 * hour;
  assert.equal(peekSession(admin, [cookie], "198.51.100.1").session.idle_until, start + 12 * hour);
  const { session, caller } = checkSession(admin, ["nope", cookie], "198.51.100.1");
  assert.deepEqual([session.idle_until, session.last_used_at, session.client_ip], [clock.now + 12 * hour, clock.now, "192.0.2.7"]);
  assert.deepEqual(caller, { actor: "operator", clientIP: "198.51.100.1" });
  assert.throws(() => checkSession(admin, [...Array<string>(8).fill(""), cookie], ""), ended); // it tries the first 8
  clock.now += 12 * hour;
  assert.throws(() => checkSession(admin, [cookie], ""), ended);

  const second = await signIn(admin, password, false, browser);
  for (let i = 0; i < 14; i++) {
    checkSession(admin, [second.cookie], "");
    clock.now += 12 * hour - 1;
  }
  clock.now += 14;
  assert.throws(() => checkSession(admin, [second.cookie], ""), ended);

  const third = await signIn(admin, password, false, browser);
  await signOut(admin, third);
  assert.deepEqual([audit().at(-1)!.action, audit().at(-1)!.targetId], ["dashboard.logout", third.session.id]);
  assert.throws(() => checkSession(admin, [third.cookie], ""), ended);
  const entries = audit().length;
  await signOut(admin, third);
  assert.equal(audit().length, entries);
});

test("a session is confirmed with the password for five minutes", async (t) => {
  const { admin, cookie, audit } = await setUp(t);
  const session = checkSession(admin, [cookie], "192.0.2.9");
  await assert.rejects(stepUp(admin, session, "not-the-password"), { code: "unauthorized", message: "invalid password" });
  const confirmed = await stepUp(admin, session, password);
  assert.equal(confirmed.session.elevated_until, start + 5 * minute);
  assert.deepEqual([audit().at(-1)!.action, audit().at(-1)!.clientIP, audit().at(-1)!.afterJSON], ["dashboard.step_up", "192.0.2.9", `{"elevated_until":"2026-11-24T09:35:00Z"}`]);
  await signOut(admin, session);
  await assert.rejects(stepUp(admin, session, password), ended);
});

test("no secret of signing in is stored or audited", async (t) => {
  const { admin, store, cookie } = await setUp(t);
  const dump = store.do((tx) => JSON.stringify(["operator_auth", "dashboard_sessions", "setup_tokens", "audit_log"].map((table) => tx.all("dump", `SELECT * FROM ${table}`))));
  for (const secret of [cookie, password]) assert.ok(!dump.includes(secret));
  assert.ok(checkSession(admin, [cookie], ""));
});
