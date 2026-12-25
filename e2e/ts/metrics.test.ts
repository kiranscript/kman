import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sentinel } from "./lib/admin.ts";
import { bearer, send, type Answer } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { behindKman, chatRequest, wantError } from "./lib/proxied.ts";
import { group, windows } from "./lib/suite.ts";
import { eventually, sleep } from "./lib/wait.ts";

function scrape(addr: string, token?: string): Promise<Answer> {
  return send(addr, "/metrics", { headers: token === undefined ? {} : bearer(token), timeout: 5000 });
}

group("metrics", (test) => {
  test("metrics are served behind the admin token, and to anyone on the listener that is opted into", async (t) => {
    const home = await installed(t);
    await home.appendConfig("metrics_listen: 127.0.0.1:0\n");
    const p = await behindKman(t, { transcript: "openai-chat", profile: "openai", home });
    await p.setPrices("gpt-4o-mini", "gpt-4o-mini-2024-07-18");
    const { admin, proxy } = p.server;
    const [, open] = (await p.server.waitLog(/msg="metrics listening" addr=(\S+)\s/)) as unknown as [string, string];

    const unsigned = await scrape(admin);
    assert.equal(unsigned.status, 401);
    assert.ok(!unsigned.body.includes("kman_"), unsigned.body);
    assert.equal((await scrape(admin, "kma_nottherealone")).status, 401);
    const signed = await scrape(admin, p.api.token);
    assert.equal(signed.status, 200);
    assert.match(signed.body, /^kman_price_data_age_seconds [0-9.e+]+$/m);
    const opted = await scrape(open);
    assert.equal(opted.status, 200);
    assert.match(opted.body, /kman_price_data_age_seconds/);
    assert.equal((await send(open, "/admin/v1/whoami")).status, 404, "the metrics listener must serve metrics only");

    // One request of each kind, then what the metrics and the store say.
    const chat = await p.chat();
    assert.equal(chat.status, 200, chat.body);
    wantError(await send(proxy, "/v1/chat/completions", { method: "POST", headers: bearer("kmv_nope"), body: chatRequest }), 401, "invalid_key");
    // Events reach the metrics a moment after the response.
    let body = "";
    await eventually(
      async () => {
        ({ body } = await scrape(open));
        return /kman_blocked_requests_total\{code="invalid_key",key_id=""\} 1/.test(body) || undefined;
      },
      () => `the metrics never counted the refused request:\n${body}`,
      { timeout: 10_000 },
    );
    for (const part of [
      `kman_requests_total{key_id="${p.keyId}"`,
      `status_class="2xx",upstream_id="`,
      `kman_tokens_total{key_id="`,
      `kman_cost_usd_total{key_id="`,
      "} 2.2e-05",
      "kman_events_dropped_total",
      "kman_events_written_total",
    ]) {
      assert.ok(body.includes(part), `the metrics lack ${part}:\n${body}`);
    }
    for (const leak of [p.secret, sentinel, "Say hello"]) assert.ok(!body.includes(leak), `the metrics hold ${leak}`);

    // The events are in the store once kman stops, and usage_hourly is counted.
    if (windows) return; // it cannot send SIGTERM to another process
    p.server.signal("SIGTERM");
    assert.equal(await p.server.wait(), 0, `the exit code:\n${p.server.logs}`);
    const db = new DatabaseSync(join(home.dataDir, "kman.db"), { readOnly: true });
    const events = db
      .prepare("SELECT kind, status, key_id, model, operation, tokens_in, cost_micro, client_ip, upstream_id, blocked_code FROM events ORDER BY kind DESC")
      .all();
    const usage = db.prepare("SELECT key_id, requests, cost_micro FROM usage_hourly").all();
    db.close();
    assert.equal(events.length, 2, JSON.stringify(events));
    const [request, blocked] = events;
    assert.deepEqual(
      [request!.kind, request!.status, request!.key_id, request!.operation, request!.cost_micro, request!.client_ip],
      ["request", 200, p.keyId, "POST /v1/chat/completions", 22, "127.0.0.1"],
    );
    assert.ok(request!.model && request!.tokens_in && request!.upstream_id, JSON.stringify(request));
    assert.deepEqual([blocked!.kind, blocked!.blocked_code, blocked!.status, blocked!.key_id], ["blocked", "invalid_key", 401, null]);
    assert.deepEqual(usage.map((row) => ({ ...row })), [{ key_id: p.keyId, requests: 1, cost_micro: 22 }]);
  });

  test("there is no metrics listener unless one is configured", async (t) => {
    const server = await (await installed(t)).serve();
    await sleep(200);
    assert.ok(!server.logs.includes("metrics listening"), server.logs);
    assert.equal((await scrape(server.admin)).status, 401);
  });
});
