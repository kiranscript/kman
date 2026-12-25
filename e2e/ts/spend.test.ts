import assert from "node:assert/strict";
import { behindKman, chatRequest, reservationFor, wantError } from "./lib/proxied.ts";
import { group, windows } from "./lib/suite.ts";

group("spend", (test) => {
  test("spend is metered, and shown beside the caps", async (t) => {
    const p = await behindKman(t, { transcript: "openai-chat", profile: "openai" });
    await p.setPrices("gpt-4o-mini", "gpt-4o-mini-2024-07-18");
    await p.setPolicy({ daily_cap_micro: 5_000_000, monthly_cap_micro: 50_000_000 });

    const answer = await p.chat();
    assert.equal(answer.status, 200, answer.body);
    // 8 input + 4 cached (at the input price) + 5 output at 2 = 22 µ$.
    const { today, month } = (await p.settled(1)).spend;
    assert.deepEqual([today.cost_micro, today.estimated_micro, today.cap_micro], [22, 0, 5_000_000]);
    assert.deepEqual([month.cost_micro, month.cap_micro], [22, 50_000_000]);
    assert.deepEqual((await p.api.listKeys()).keys.map((key) => key.spend?.today.cost_micro), [22]);
  });

  // Spend reaches the store when kman stops, and is read back when it starts.
  test("spend survives a restart", async (t) => {
    if (windows) t.skip("Windows cannot send SIGTERM to another process");
    const p = await behindKman(t, { transcript: "openai-chat", profile: "openai" });
    await p.setPrices("gpt-4o-mini", "gpt-4o-mini-2024-07-18");
    await p.chat();
    await p.settled(1);
    p.server.signal("SIGTERM");
    assert.equal(await p.server.wait(), 0, `the exit code:\n${p.server.logs}`);
    await p.restart();
    const { today, month } = (await p.key()).spend;
    assert.deepEqual([today.cost_micro, month.requests], [22, 1]);
  });

  test("regression F1: a request with no model is refused on a capped key", async (t) => {
    const p = await behindKman(t, { profile: "openai" });
    await p.setPolicy({ daily_cap_micro: 5_000_000 });
    for (const body of [`{"messages":[]}`, `[{"model":"gpt-4o-mini"}]`, `not json`]) {
      wantError(await p.chat(body), 403, "unmetered_request");
    }
    wantError(await p.send("GET", "/v1/models"), 403, "unmetered_request");
    assert.equal(p.mock.requests.length, 0);
  });

  test("a model with no price is refused, with how to price it", async (t) => {
    const p = await behindKman(t, { profile: "openai" });
    await p.setPolicy({ daily_cap_micro: 5_000_000 });
    const answer = await p.chat(`{"model":"gpt-unpriced-1"}`);
    wantError(answer, 403, "unknown_model_price");
    for (const part of ["Pricing", "gpt-unpriced-1", "PUT /admin/v1/price-overrides"]) assert.ok(answer.body.includes(part), answer.body);
  });

  test("regression F2: a flood of upstream errors does not use up a cap", async (t) => {
    const p = await behindKman(t, { transcript: "openai-429", profile: "openai" });
    await p.setPrices("gpt-4o-mini");
    await p.setPolicy({ daily_cap_micro: 2100 }); // room for one reservation, and no more
    for (let i = 0; i < 3; i++) {
      const answer = await p.chat();
      assert.equal(answer.status, 429, `request ${i}: ${answer.body}`);
    }
    const { today } = (await p.settled(0)).spend;
    assert.deepEqual([today.cost_micro, today.reserved_micro], [0, 0]);
  });

  // The decision made for #41: it runs through a cap, and can't be a way round one.
  test("a success with no usage is charged as an estimate, and runs down the cap", async (t) => {
    const p = await behindKman(t, { transcript: "openai-no-usage", profile: "openai" });
    await p.setPrices("gpt-4o-mini");
    const estimate = reservationFor(chatRequest);
    await p.setPolicy({ daily_cap_micro: estimate + 100 });
    const first = await p.chat();
    assert.equal(first.status, 200, first.body);
    const { today } = (await p.settled(1)).spend;
    assert.deepEqual([today.cost_micro, today.estimated_micro], [estimate, estimate]);
    wantError(await p.chat(), 403, "spend_cap_reached");
    assert.equal(p.mock.requests.length, 1);
  });

  // The failure test of SPEC §17: the app can't take the half for the whole, and the
  // key is charged the whole reservation as an estimate.
  test("a stream killed midway cuts the app off and charges the reservation", async (t) => {
    const p = await behindKman(t, { transcript: "openai-killed", profile: "openai" });
    await p.setPrices("gpt-4o-mini");
    const body = `{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"Say hello"}]}`;
    await assert.rejects(p.chat(body), "the app read a cut stream to its end as if it were whole");
    const estimate = reservationFor(body);
    const { today } = (await p.settled(1)).spend;
    assert.deepEqual([today.cost_micro, today.estimated_micro], [estimate, estimate]);
  });
});
