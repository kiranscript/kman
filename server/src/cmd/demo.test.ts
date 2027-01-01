import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Browser, json } from "../../testing/dashboard.ts";
import { tempDir } from "../../testing/files.ts";
import { cleanEnv, exe, inOurWords, run, Serving } from "../../testing/kman.ts";

const go = process.env["KMAN_GO_BIN"];
const windows = process.platform === "win32";
const demoLink = /^\s*(http:\/\/kman\.localhost:(\d+)\/ui\/)\s*$/m;
const hourMs = 60 * 60 * 1000;
const builtUI = path.join(import.meta.dirname, "..", "..", "..", "internal", "dashboard", "spadist", "index.html");

function demoEnv(t: TestContext, extra: Record<string, string> = {}) {
  const tmp = tempDir(t);
  const home = tempDir(t);
  const config = tempDir(t);
  const data = tempDir(t);
  const env = cleanEnv({
    HOME: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    ...(windows ? { APPDATA: config, LOCALAPPDATA: data } : { XDG_CONFIG_HOME: config, XDG_DATA_HOME: data }),
    ...extra,
  });
  return { tmp, home, config, data, env };
}

async function startDemo(t: TestContext, file: string, args: string[], env: Record<string, string>) {
  const kman = new Serving(t, ["demo", ...args], env, file);
  const match = await kman.printed(demoLink);
  const [, link, port] = match;
  const dir = /a throwaway install in (\S+),/.exec(kman.output)?.[1];
  assert.ok(dir, `kman demo did not print its install directory:\n${kman.output}`);
  assert.doesNotMatch(kman.output, /\/ui\/login\//);
  assert.doesNotMatch(kman.output, /\/ui\/setup\//);
  const browser = new Browser(`127.0.0.1:${port}`, new URL(link).origin);
  return { kman, link, port, dir, browser };
}

type UpstreamList = {
  upstreams: { name: string; preset: string; profile: string; host: string; tls: boolean; credentials?: { name: string }[] }[];
};
type KeyList = {
  keys: {
    name: string;
    kind: string;
    upstream: string;
    credential: string;
    note: string;
    tags: string[];
    status: string;
    spend?: { today: { requests: number; cost_micro: number }; month: { requests: number; cost_micro: number } };
    last_seen?: { at: string; country: string; asn: string; as_org: string; client: string };
  }[];
};
type CanaryList = {
  canaries: {
    name: string;
    planted: string;
    state: string;
    fires: number;
    last_use?: { address_withheld?: boolean; country: string; asn: number; as_org: string; client: string };
  }[];
};
type IncidentList = {
  incidents: { key_name: string; planted?: string; state: string; severity: string; rules: string[]; detection_count: number; opened_at: string }[];
};
type EventPage = {
  events: { key_name: string; kind: string; refusal_code: string; country: string; asn: number; client: string }[];
  geoip: { country: boolean; asn: boolean };
};

async function collectDemoSnapshot(browser: Browser) {
  const statusBefore = json<{ needs_setup: boolean; authenticated: boolean; demo: boolean }>(await browser.ask("GET", "/ui/api/auth/status"));
  assert.deepEqual(statusBefore, { needs_setup: false, authenticated: false, demo: true });

  const uiPage = await browser.ask("GET", "/ui/");
  if (fs.existsSync(builtUI)) assert.equal(uiPage.status, 200, uiPage.body);
  else assert.deepEqual([uiPage.status, uiPage.body.includes("Dashboard assets are not built")], [503, true]);
  assert.match(String(uiPage.headers["content-type"] ?? ""), /text\/html/i);

  const login = await browser.ask("POST", "/ui/api/auth/demo", {});
  assert.equal(login.status, 200, login.body);

  const statusAfter = json<{ needs_setup: boolean; authenticated: boolean; demo: boolean }>(await browser.ask("GET", "/ui/api/auth/status"));
  assert.equal(statusAfter.needs_setup, false);
  assert.equal(statusAfter.authenticated, true);
  assert.equal(statusAfter.demo, true);

  const sysStatus = json<{ demo: boolean; geoip: { country: boolean; asn: boolean } }>(await browser.ask("GET", "/ui/api/system/status"));
  assert.equal(sysStatus.demo, true);
  assert.deepEqual({ country: sysStatus.geoip.country, asn: sysStatus.geoip.asn }, { country: true, asn: true });

  const upstreams = json<UpstreamList>(await browser.ask("GET", "/ui/api/v1/upstreams")).upstreams.map((u) => ({
    name: u.name,
    preset: u.preset,
    profile: u.profile,
    host: u.host,
    tls: u.tls,
    credentials: (u.credentials ?? []).map((c) => c.name).sort(),
  }));
  assert.deepEqual(upstreams, [{ name: "demo-openai", preset: "openai", profile: "openai", host: "127.0.0.1", tls: false, credentials: ["demo-openai"] }]);

  const keys = json<KeyList>(await browser.ask("GET", "/ui/api/v1/keys"))
    .keys.map((k) => ({
      name: k.name,
      kind: k.kind,
      upstream: k.upstream,
      credential: k.credential,
      note: k.note,
      tags: k.tags,
      status: k.status,
      spend: k.spend
        ? {
            todayRequests: k.spend.today.requests,
            todayCost: k.spend.today.cost_micro,
            monthRequests: k.spend.month.requests,
            monthCost: k.spend.month.cost_micro,
          }
        : undefined,
      lastSeen: k.last_seen && { country: k.last_seen.country, asn: k.last_seen.asn, as_org: k.last_seen.as_org, client: k.last_seen.client },
      lastSeenAt: k.last_seen?.at,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(
    keys.map((k) => k.name),
    ["report-job", "support-bot"],
  );
  for (const key of keys) {
    assert.equal(key.note, "made by kman demo");
    assert.ok(key.spend && key.spend.monthRequests > 0 && key.spend.monthCost > 0, JSON.stringify(key));
    assert.ok(key.lastSeenAt, JSON.stringify(key));
  }
  const keyByName = new Map(keys.map((k) => [k.name, k]));
  assert.ok(Date.now() - Date.parse(keyByName.get("report-job")!.lastSeenAt!) > 2 * hourMs, "report-job last_seen must be ~3h ago");
  assert.ok(Date.now() - Date.parse(keyByName.get("support-bot")!.lastSeenAt!) > 30 * 60 * 1000, "support-bot last_seen must be ~1h ago");
  const normalizedKeys = keys.map((k) => ({
    name: k.name,
    kind: k.kind,
    upstream: k.upstream,
    credential: k.credential,
    note: k.note,
    tags: k.tags,
    status: k.status,
    spend: k.spend,
    lastSeen: k.lastSeen,
  }));

  const canaries = json<CanaryList>(await browser.ask("GET", "/ui/api/v1/canaries")).canaries.map((c) => ({
    name: c.name,
    planted: c.planted,
    state: c.state,
    fires: c.fires,
    lastUse: c.last_use,
  }));
  assert.deepEqual(canaries, [
    {
      name: "decoy-env",
      planted: "the .env file of the billing-service repository",
      state: "fired",
      fires: 1,
      lastUse: { address_withheld: true, country: "NL", asn: 64510, as_org: "Example Hosting BV", client: "curl/8" },
    },
  ]);

  const rawIncidents = json<IncidentList>(await browser.ask("GET", "/ui/api/v1/incidents?open=true")).incidents;
  const incidents = rawIncidents
    .map((i) => ({ key_name: i.key_name, planted: i.planted ?? "", state: i.state, severity: i.severity, rules: i.rules, detection_count: i.detection_count }))
    .sort((a, b) => a.key_name.localeCompare(b.key_name));
  assert.equal(rawIncidents.length, 3, JSON.stringify(rawIncidents));
  const byKey = new Map(rawIncidents.map((i) => [i.key_name, i]));
  assert.deepEqual(byKey.get("decoy-env")?.rules, ["canary"]);
  assert.equal(byKey.get("decoy-env")?.severity, "critical");
  assert.ok(byKey.get("support-bot")?.rules.includes("new_country"), JSON.stringify(byKey.get("support-bot")));
  assert.equal(byKey.get("support-bot")?.severity, "high");
  assert.ok(Date.now() - Date.parse(byKey.get("support-bot")!.opened_at) > 12 * hourMs, "support-bot incident must be in the past");
  assert.deepEqual(byKey.get("report-job")?.rules, ["new_client"]);
  assert.equal(byKey.get("report-job")?.severity, "medium");
  assert.ok(Date.now() - Date.parse(byKey.get("report-job")!.opened_at) > hourMs, "report-job incident must be in the past");

  let page: EventPage = { events: [], geoip: { country: false, asn: false } };
  const deadline = performance.now() + 10_000;
  for (;;) {
    page = json<EventPage>(await browser.ask("GET", "/ui/api/v1/events?limit=1000"));
    if (page.events.length >= 75 || performance.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(page.events.length, 75);
  assert.deepEqual(page.geoip, { country: true, asn: true });

  const tally = new Map<string, number>();
  for (const e of page.events) {
    const key = [e.key_name, e.kind, e.refusal_code, e.country, e.asn, e.client].join("|");
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const eventCounts = Object.fromEntries([...tally.entries()].sort(([a], [b]) => a.localeCompare(b)));

  const exposureData = json<{ keys_checked: number; findings: { name: string; rule: string; message: string; fix: string }[] }>(await browser.ask("GET", "/ui/api/v1/exposure"));
  const exposure = {
    keys_checked: exposureData.keys_checked,
    findings: exposureData.findings.map(({ name, rule, message, fix }) => ({ name, rule, message, fix })).sort((a, b) => a.name.localeCompare(b.name) || a.rule.localeCompare(b.rule)),
  };

  return { upstreams, keys: normalizedKeys, canaries, incidents, eventCounts, geoip: page.geoip, exposure };
}

test("demo refuses --config-dir pointing at an existing install and leaves everything untouched", async (t) => {
  const { tmp, env } = demoEnv(t, { KMAN_PROXY_LISTEN: "127.0.0.1:0", KMAN_ADMIN_LISTEN: "127.0.0.1:0" });
  const install = new Serving(t, ["--no-open"], env);
  await install.logged(/msg="kman is running"/);
  assert.equal(await install.stop(), 0);

  const configDir = path.join(windows ? env["APPDATA"] : env["XDG_CONFIG_HOME"], "kman");
  const configPath = path.join(configDir, "kman.yaml");
  const before = fs.readFileSync(configPath, "utf8");

  const node = await run(exe, ["demo", "--config-dir", configDir], { env });
  assert.equal(node.code, 1);
  assert.ok(node.stderr.includes("throwaway") && node.stderr.includes(configDir), node.stderr);
  assert.equal(fs.readFileSync(configPath, "utf8"), before);
  assert.deepEqual(fs.readdirSync(tmp), []);

  if (go) {
    const want = await run(go, ["demo", "--config-dir", configDir], { env });
    assert.deepEqual(node.code, want.code);
    assert.equal(node.stderr, inOurWords(want.stderr));
    assert.deepEqual(fs.readdirSync(tmp), []);
  }
});

test("demo refuses an empty --config-dir and extra positional arguments", async (t) => {
  const { tmp, env } = demoEnv(t);
  const empty = tempDir(t);
  for (const args of [["demo", "--config-dir", empty], ["demo", "extra"]]) {
    const node = await run(exe, args, { env });
    assert.equal(node.code, 1);
    if (args[1] === "--config-dir") assert.ok(node.stderr.includes("throwaway"), node.stderr);
    assert.deepEqual(fs.readdirSync(tmp), []);
    if (go) {
      const want = await run(go, args, { env });
      assert.equal(node.code, want.code);
      assert.equal(node.stderr, inOurWords(want.stderr));
    }
  }
});

test("demo ignores KMAN_* variables, writes no serve-addr or INFO logs, and cleans up on SIGINT and SIGHUP", async (t) => {
  const signals: NodeJS.Signals[] = windows ? ["SIGTERM"] : ["SIGINT", "SIGHUP"];
  for (const signal of signals) {
    const { tmp, home, config, data, env } = demoEnv(t);
    const poisoned = {
      ...env,
      KMAN_ADMIN_URL: "http://127.0.0.1:1",
      KMAN_ADMIN_TOKEN: "kma_real",
      KMAN_MASTER_KEY: "real",
      KMAN_PROXY_LISTEN: "0.0.0.0:80",
      KMAN_ADMIN_LISTEN: "0.0.0.0:81",
      KMAN_DATA_DIR: path.join(home, "should-not-exist"),
      KMAN_CONFIG_DIR: path.join(home, "should-not-exist-cfg"),
      KUBERNETES_SERVICE_HOST: "10.0.0.1",
    };
    const { kman, link, dir } = await startDemo(t, exe, ["--print-link"], poisoned);
    assert.ok(link.includes("kman.localhost") && link.endsWith("/ui/"), link);
    assert.ok(kman.output.includes("DEMO"), kman.output);
    assert.ok(kman.output.includes("The demo is ready."), kman.output);
    assert.doesNotMatch(kman.log, /level=INFO/);
    assert.ok(!fs.existsSync(path.join(dir, "data", ".kman-serve-addr")));
    assert.deepEqual(fs.readdirSync(tmp), [path.basename(dir)]);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.deepEqual(fs.readdirSync(config), []);
    assert.deepEqual(fs.readdirSync(data), []);

    kman.child.kill(signal);
    const ended = await kman.exited;
    if (!windows) {
      assert.equal(ended, 0, `demo exited ${ended} on ${signal}:\n${kman.output}${kman.log}`);
      assert.deepEqual(fs.readdirSync(tmp), [], `demo left files behind after ${signal}`);
    }
  }
});

test("demo seeds the expected story, keys, incidents, canary, spend, and events matching Go", async (t) => {
  const { env } = demoEnv(t);
  const nodeDemo = await startDemo(t, exe, ["--no-open"], env);
  const nodeSnap = await collectDemoSnapshot(nodeDemo.browser);
  assert.equal(await nodeDemo.kman.stop(), 0);

  if (go) {
    const { env: goEnv } = demoEnv(t);
    const goDemo = await startDemo(t, go, ["--no-open"], goEnv);
    const goSnap = await collectDemoSnapshot(goDemo.browser);
    assert.equal(await goDemo.kman.stop(), 0);
    assert.deepEqual(nodeSnap, goSnap);
  }
});
