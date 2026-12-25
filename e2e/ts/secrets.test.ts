// The planted-secrets sweep (docs/security-review-v0.1.0.md, SPEC §1 invariant 3).
// Every secret kman handles is a distinctive string. One session creates, uses,
// lists, audits and breaks things with all of them, and then everything kman wrote
// or said is searched: responses, streams, pages, alerts, the log and the files. A
// secret may be only where it is meant to: in the response that creates it, the
// file that holds it by design, and the one request that needs it.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { DashboardSession } from "./lib/dashboard.ts";
import { bearer, send, type Answer, type Request } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { closedPort, serveHTTP, type Received } from "./lib/servers.ts";
import { Sink } from "./lib/sink.ts";
import { group } from "./lib/suite.ts";
import { eventually } from "./lib/wait.ts";

const credential = "sk-planted-credential-Zq7Lw3Vx9TnB5RhK2MdF8YcA4SgJ6PeU1XoN0IvC";
const basicUser = "svc-planted-user";
const basicPassword = "planted-basic-password-Hy4Rk8Wm2Tq6Nb0Jc9Fd3Ls5Va7Xe1Zo";
const dashboardPassword = "planted-dash-password-Qx9Wm2Lp7Kr4";
/**
 * What an app put in its User-Agent that it should not have. kman keeps the
 * header's product and major version and nothing else (ADR 0012).
 */
const userAgent = "planted-ua-Bn3Qs8Wd5Yk1Hp7Tf4Rm9Xc2Lv6Ja0Ze";

/** What a token holds after its prefix and id, up to its checksum. */
function secretBody(token: string): string {
  return token.slice(token.lastIndexOf("_") + 1).slice(0, 43);
}

function headerText(headers: NodeJS.Dict<string[]>): string {
  return Object.entries(headers)
    .flatMap(([name, values]) => values!.map((value) => `${name}: ${value}\n`))
    .join("");
}

group("secrets", (test) => {
  test("planted secrets appear only where they are meant to", async (t) => {
    const home = await installed(t);
    /** All that kman wrote or said, by where it came from. */
    const said: { from: string; text: Buffer }[] = [];
    const add = (from: string, text: string | Buffer) => void said.push({ from, text: Buffer.from(text as string) });
    const addAnswer = (from: string, answer: Answer) => add(`${from} (${answer.status})`, headerText(answer.headers) + answer.body);

    const masterKey = (await readFile(join(home.configDir, "master.key"), "utf8")).trim();
    const rawMasterKey = Buffer.from(masterKey, "base64");
    assert.equal(rawMasterKey.length, 32, "the master key is not 32 bytes of base64");

    const upstreamGot: Received[] = [];
    const upstream = await serveHTTP(t, (req, res) => {
      upstreamGot.push(req);
      if (req.uri === "/v1/denied") res.writeHead(401, { "Content-Type": "application/json" }).end(`{"error":{"message":"denied"}}`);
      else if (req.uri === "/v1/stream") res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: {"n":1}\n\ndata: [DONE]\n\n`);
      else res.writeHead(200, { "Content-Type": "application/json" }).end(`{"ok":true}`);
    });

    const server = await home.serve();
    const dashboard = await DashboardSession.setUp(server, dashboardPassword);
    const ownerToken = await dashboard.mintAdminToken("owner");
    home.useAdminToken(ownerToken);
    const api = await home.admin(server);

    // Credentials: bearer, Basic, and of an upstream that is down.
    const plain = { host: upstream.host, port: upstream.port, tls: false, path_allowlist: ["* /**"] };
    await api.addUpstream({ ...plain, name: "mock", credential: { name: "main", secret: credential } });
    await api.addUpstream({ ...plain, name: "basic", auth: { style: "basic" }, credential: { name: "basic", secret: `${basicUser}:${basicPassword}` } });
    await api.addUpstream({ ...plain, name: "down", port: await closedPort(), credential: { name: "down-cred", secret: credential } });

    // Virtual keys, admin tokens, a canary and an alert channel, each shown once, at creation.
    const one = await api.createKey({ name: "app-one", upstream: "mock" });
    const two = await api.createKey({ name: "app-two", upstream: "basic" });
    const down = await api.createKey({ name: "app-down", upstream: "down" });
    const ci = await api.createAdminToken("ci");
    const rotated = await api.rotateAdminToken("ci");
    const canary = await api.createCanary({ name: "decoy", planted: "the deploy repo's .env" });
    const pager = await Sink.start(t, 200);
    const signing = await api.addWebhook("pager", pager);

    // Traffic: good requests, an upstream's refusal, a key that does not exist, a
    // canary, and an upstream that is down, with followers of the events.
    const streams = { "admin API": await api.streamEvents(), dashboard: await dashboard.stream("?feed=1") };
    const badKey = `kmn_AAAAAAAA_${"B".repeat(49)}`;
    const ask = async (what: string, status: number, path: string, req: Request) => {
      const answer = await send(server.proxy, path, req);
      assert.equal(answer.status, status, `${what}: ${answer.body}`);
      addAnswer(`the proxy's response to ${what}`, answer);
    };
    await ask("a request", 200, `/v1/things?api_key=${credential.slice(0, 8)}`, { method: "POST", headers: bearer(one.secret), body: `{"model":"m"}` });
    await ask("a request with a Basic credential", 200, "/v1/things", { headers: bearer(two.secret) });
    await ask("a request for a stream", 200, "/v1/stream", { headers: bearer(one.secret) });
    await ask("a request the upstream refuses", 401, "/v1/denied", { headers: bearer(one.secret) });
    await ask("a request with a forged key", 401, "/v1/things", { headers: bearer(badKey) });
    await ask("a request with a canary", 401, "/v1/things", { headers: bearer(canary.secret) });
    await ask("a request to an upstream that is down", 502, "/v1/things", { headers: bearer(down.secret) });
    for (const [key, status, agent] of [
      [one.secret, 200, `planted-app/1.4.2 (${userAgent}; ops@planted.example)`],
      [badKey, 401, one.secret],
      [badKey, 401, `x/1 ${one.secret} ${userAgent}`],
      [badKey, 401, userAgent],
    ] as const) {
      await ask("a request with a User-Agent", status, "/v1/things", { headers: { ...bearer(key), "User-Agent": agent } });
    }
    for (const name of ["X-Api-Key", "Api-Key", "X-Goog-Api-Key", "X-Postmark-Server-Token"]) {
      addAnswer(`the proxy's response to a key in ${name}`, await send(server.proxy, "/v1/other", { headers: { [name]: one.secret } }));
    }

    // The canary's incident and alert, and the store, are written a moment later.
    await api.waitIncident("the canary opened no incident", () => true);
    await pager.waitFor(`"kind":"canary"`);
    await eventually(async () => (await api.events({ limit: 100 })).events.some((e) => e.client?.startsWith("planted-app")) || undefined, "the requests never reached the store");

    // What fails, and what plain commands print.
    addAnswer("the admin API's refusal of a name", await api.raw("POST", "/credentials", { body: { name: "Bad Name", upstream: "mock", secret: credential } }));
    addAnswer("the admin API's refusal of an upstream", await api.raw("POST", "/credentials", { body: { name: "second", upstream: "nowhere", secret: credential } }));
    for (const [env, args] of [
      [{}, ["version"]],
      [{ KMAN_ADMIN_URL: `http://${server.admin}` }, []],
    ] as [Record<string, string>, string[]][]) {
      const { stdout, stderr } = await home.with(env).run(args);
      add(`kman ${args.join(" ")}`.trim(), stdout + stderr);
    }

    // Everything both APIs can be asked for: each GET route of the published document,
    // for each thing there is.
    await api.updateSettings({ expose_client_addresses: true }); // a key's clients are refused without it
    const known = {
      keys: (await api.listKeys()).keys.map((key) => key.id),
      canaries: [canary.canary.id],
      incidents: (await api.listIncidents()).incidents.map((incident) => String(incident.id)),
      upstreams: ["mock", "basic", "down"],
    };
    const document = JSON.parse((await api.raw("GET", "/openapi.json")).body) as {
      paths: Record<string, { get?: { responses: { 200: { content: Record<string, unknown> } } } }>;
    };
    const paths = Object.entries(document.paths)
      .filter(([, { get }]) => get && !("text/event-stream" in get.responses[200].content))
      .flatMap(([path]) => {
        const route = path.replace("/admin/v1", "");
        const [, collection] = route.split("/");
        if (!/\{\w+\}/.test(route)) return [route];
        const ids = known[collection as keyof typeof known] ?? [];
        assert.ok(ids.length > 0, `the sweep has nothing to ask ${path} for`);
        return ids.map((id) => route.replace(/\{\w+\}/, id));
      });
    const extra = ["/audit?limit=1000", "/audit?latest=true", "/events?limit=100"];
    for (const path of [...paths, ...extra]) {
      const answers = { "the admin API": await api.raw("GET", path), "the dashboard's API": await dashboard.get(`/ui/api/v1${path}`) };
      for (const [from, answer] of Object.entries(answers)) {
        // These upstreams have no preset to be synchronised with.
        const want = path.endsWith("/sync") ? 400 : 200;
        assert.equal(answer.status, want, `${from}, GET ${path}: ${answer.body}`);
        addAnswer(`${from}, GET ${path}`, answer);
      }
    }
    for (const path of ["/ui/api/auth/status", "/ui/api/auth/sessions", "/ui/api/system/status"]) {
      const answer = await dashboard.get(path);
      assert.equal(answer.status, 200, `GET ${path}: ${answer.body}`);
      addAnswer(`GET ${path}`, answer);
    }

    // The dashboard's pages, signed in. The build may have no dashboard in it: then
    // each is a page that says so.
    for (const path of ["/ui/", "/ui/login", "/ui/setup/nope", "/ui/keys", "/ui/upstreams", "/ui/canaries", "/ui/incidents/1", "/ui/settings"]) {
      const answer = await dashboard.get(path);
      assert.match(answer.body, /<!doctype html>/i, `GET ${path} is no page`);
      addAnswer(`the page ${path}`, answer);
    }

    await api.revokeKey(two.key.id);
    await api.disableKey(down.key.id);
    await api.updateSettings({ default_key_ttl_seconds: 86400 });
    await pager.waitFor("key.disable", down.key.id);

    const [, cookie] = dashboard.sessionCookie!;
    await server.stop();
    add("the log", server.logs);
    for (const [from, stream] of Object.entries(streams)) {
      await stream.ended;
      assert.ok(stream.text.includes("planted-app/1"), `the ${from}'s stream did not show the requests:\n${stream.text}`);
      add(`the ${from}'s stream`, stream.text);
    }
    for (const alert of pager.received) add("an alert", headerText(alert.headers) + alert.body);

    // A second start, with the master key from the environment: kman warns about it
    // and must not print it.
    const fromEnvironment = home.with({ KMAN_MASTER_KEY: masterKey });
    await fromEnvironment.editConfig("key_source: file", "key_source: env");
    const again = await fromEnvironment.serve();
    await again.stop();
    add("the log with the master key from the environment", again.logs);

    // The upstream gets the credentials where they belong, and no virtual key anywhere.
    const authorizations = upstreamGot.flatMap((req) => req.headers.authorization ?? []);
    assert.ok(authorizations.includes(`Bearer ${credential}`), "the upstream did not get the bearer credential");
    assert.ok(authorizations.includes(`Basic ${btoa(`${basicUser}:${basicPassword}`)}`), "the upstream did not get the Basic credential");
    for (const req of upstreamGot) {
      for (const { secret } of [one, two, down]) assert.ok(!JSON.stringify(req).includes(secretBody(secret)), `the upstream got a virtual key: ${JSON.stringify(req)}`);
      assert.ok(!req.body.includes(credential) && !req.uri.includes(credential), "the upstream got the credential outside its header");
    }

    // The files: the raw database and everything beside it, the configuration and the key.
    const files: string[] = [];
    for (const dir of [home.dataDir, home.configDir]) {
      for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) if (entry.isFile()) files.push(join(entry.parentPath, entry.name));
    }
    for (const wanted of ["kman.db", "kman.yaml", "master.key"]) assert.ok(files.some((file) => basename(file) === wanted), `there is no ${wanted} in ${files.join(", ")}`);
    for (const file of files) add(`the file ${relative(home.root, file)}`, await readFile(file));

    /** Each secret, with the parts of it that would give it away too. */
    const token = (secret: string) => [secret, secretBody(secret)];
    const secrets: Record<string, (string | Buffer)[]> = {
      "credential": [credential],
      "Basic credential": [`${basicUser}:${basicPassword}`, basicPassword],
      "User-Agent": [userAgent, "ops@planted.example", "planted-app/1.4"],
      "virtual key app-one": token(one.secret),
      "virtual key app-two": token(two.secret),
      "virtual key app-down": token(down.secret),
      "canary": token(canary.secret),
      "owner's admin token": token(ownerToken),
      "admin token ci, before its rotation": token(ci.secret),
      "admin token ci, after its rotation": token(rotated.secret),
      "signing secret of the channel": [signing],
      "address of the channel": ["TOKEN-pager"],
      "dashboard password": [dashboardPassword],
      "dashboard session cookie": [cookie],
      "master key": [masterKey, masterKey.slice(0, 40), rawMasterKey],
    };
    const found = Object.entries(secrets).flatMap(([name, parts]) =>
      said
        .filter(({ text }) => parts.some((part) => text.includes(part)))
        .map(({ from }) => `the ${name} is in ${from}`),
    );
    // The master key's own file holds it by design, and shows that the search finds things.
    assert.deepEqual(found, [`the master key is in the file ${relative(home.root, join(home.configDir, "master.key"))}`]);
    t.log(`searched ${said.length} outputs for ${Object.keys(secrets).length} secrets`);
  });
});
