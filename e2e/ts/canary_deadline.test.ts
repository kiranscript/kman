// The canary deadline gate (SPEC §17): a canary's alert, and a disabled key's, reach
// a channel within 5 s under 256-way load with another channel hung. It is about
// real queues, a real SQLite and a real clock, so it runs by itself: run.ts leaves
// it out unless it is asked for, and CI gives it a job of its own.
import assert from "node:assert/strict";
import { bearer, send } from "./lib/http.ts";
import { serveWithAdmin } from "./lib/kman.ts";
import { startLoad } from "./lib/load.ts";
import { Sink } from "./lib/sink.ts";
import { group } from "./lib/suite.ts";
import { eventually, sleep } from "./lib/wait.ts";

const clients = 256;
const deadline = 5000;

group("canary_deadline", (test) => {
  test("a canary's alert and a disabled key's arrive within 5 s, under 256-way load and with a channel hung", async (t) => {
    const { server, api } = await serveWithAdmin(t);
    const load = await startLoad(t, clients);
    await api.addPlainUpstream("load", load.host, load.port);
    const loadKey = await api.createKey({ name: "load", upstream: "load" });
    const victim = await api.createKey({ name: "victim", upstream: "load" });
    await api.disableKey(victim.key.id);

    const [hung, pager] = [await Sink.start(t, "hang"), await Sink.start(t, 200)];
    await api.addWebhook("hung", hung);
    await api.addWebhook("pager", pager);
    const canary = await api.createCanary({ name: "decoy", planted: "the deploy repo's .env" });

    load.run(server.proxy, loadKey.secret);
    await load.everyClientAnswered();
    await sleep(1000); // let it build

    const alerted = (kind: string, id: string) => pager.received.find(({ body }) => body.includes(`"kind":"${kind}"`) && body.includes(id));
    assert.ok(!alerted("canary", canary.canary.id) && !alerted("disabled_key", victim.key.id), "it alerted before any use");
    const start = Date.now();
    const use = (secret: string) => send(server.proxy, "/v1/chat/completions", { method: "POST", headers: bearer(secret), body: "{}" });
    assert.equal((await use(canary.secret)).status, 401);
    assert.equal((await use(victim.secret)).status, 403);

    const late = deadline + 5000; // long enough to tell a late alert from one that never comes
    const arrival = async (kind: string, id: string) => {
      const { at } = await eventually(() => alerted(kind, id), `no ${kind} alert for ${id} arrived`, { timeout: late, every: 5 });
      return at - start;
    };
    const [sawCanary, sawDisabled] = await Promise.all([arrival("canary", canary.canary.id), arrival("disabled_key", victim.key.id)]);
    t.log(`canary alert after ${sawCanary} ms, disabled-key alert after ${sawDisabled} ms, with ${load.answered()} requests answered to ${clients} clients and a channel hung`);
    assert.ok(sawCanary <= deadline, `the canary alert arrived after ${sawCanary} ms, want within ${deadline}`);
    assert.ok(sawDisabled <= deadline, `the disabled-key alert arrived after ${sawDisabled} ms, want within ${deadline}`);
    // The gate means nothing without its load, to the end, and its hung channel.
    await load.everyClientAnswered();
    assert.ok(hung.received.length > 0, "the hung channel was sent nothing");
  });
});
