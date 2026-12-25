import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { sentinel, wantAdminError } from "./lib/admin.ts";
import { DashboardSession } from "./lib/dashboard.ts";
import { installed, serveWithAdmin } from "./lib/kman.ts";
import { group, type T } from "./lib/suite.ts";
import { eventually, sleep } from "./lib/wait.ts";

/**
 * Stands in for the operator's HTTPS proxy: what kman reaches for arrives here, as
 * the line naming where it was going, and goes no further. Nothing leaves the machine.
 */
async function recordingProxy(t: T): Promise<{ calls: string[]; env: Record<string, string> }> {
  const calls: string[] = [];
  const listener = createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8").on("data", (part: string) => {
      const whole = text.includes("\n");
      text += part;
      if (whole || !text.includes("\n")) return;
      calls.push(text.split("\r\n")[0]!);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.cleanup(() => void listener.close());
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const names = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy"];
  return { calls, env: { ...Object.fromEntries(names.map((name) => [name, url])), NO_PROXY: "" } };
}

const longAgo = "2020-01-01T00:00:00Z";

group("dayone", (test) => {
  test("a backup is restored, and rolls back what came after it", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    await api.addOpenAI();
    const backup = await api.backup();
    assert.ok(!backup.includes(sentinel), "the backup holds a credential in the clear");
    assert.equal(backup.subarray(0, 16).toString("latin1"), "SQLite format 3\0");
    await api.createAdminToken("after-the-backup");

    const dashboard = await DashboardSession.signIn(server);
    const answer = await dashboard.restore(backup);
    assert.equal(answer.status, 200, answer.body);
    assert.equal((JSON.parse(answer.body) as { ok: boolean }).ok, true, answer.body);

    await server.stop();
    const after = await home.admin(await home.serve());
    assert.deepEqual((await after.getUpstream("openai")).credentials?.map((c) => c.last4), ["WXYZ"]);
    const tokens = (await after.listAdminTokens()).tokens.map((token) => token.name);
    assert.deepEqual(tokens, ["owner"], "the token made after the backup must be gone");
    const { entries } = await after.audit();
    assert.ok(entries.some((e) => e.actor === "operator" && e.action === "data.restore"), JSON.stringify(entries));
  });

  test("a restore with the wrong master key changes nothing", async (t) => {
    const { server, api } = await serveWithAdmin(t);
    await api.addOpenAI();
    const backup = await api.backup();
    // Rekey after the backup: the backup needs the key from before it.
    const dashboard = await DashboardSession.signIn(server);
    await dashboard.mustPost("/ui/api/system/rekey", {});
    await api.createAdminToken("after-the-backup");
    const answer = await dashboard.restore(backup);
    assert.notEqual(answer.status, 200, answer.body);
    assert.ok(answer.body.includes("does not open this backup"), answer.body);
    assert.equal((await api.getUpstream("openai")).credentials?.length, 1);
    assert.ok((await api.listAdminTokens()).tokens.some((token) => token.name === "after-the-backup"), "the refused restore took a token away");
  });

  test("a prune is audited, and refused for the future", async (t) => {
    const { api } = await serveWithAdmin(t);
    const pruned = await api.prune({ before: longAgo });
    assert.deepEqual([pruned.events, pruned.hourly_usage, pruned.delivered_alerts, pruned.audit_entries], [0, 0, 0, 0]);
    await api.prune({ before: longAgo, audit_log: true });
    const { entries } = await api.audit();
    assert.equal(entries.filter((e) => e.action === "data.prune").length, 2, `the audit log must hold both prunes: ${JSON.stringify(entries)}`);
    await wantAdminError(api.prune({ before: "2999-01-01T00:00:00Z" }), "invalid", "future");
  });

  // ADR 0008.
  test("nothing contacts GitHub unless the operator runs the check", async (t) => {
    const { calls, env } = await recordingProxy(t);
    const home = (await installed(t)).with(env);
    const { server, api } = await serveWithAdmin(t, home);
    await home.mustRun("version");
    await home.with({ KMAN_ADMIN_URL: `http://${server.admin}` }).mustRun();
    await api.backup();
    await api.prune({ before: longAgo });
    await api.audit();
    await sleep(300);
    assert.deepEqual(calls, [], "kman reached out without being asked");

    const { code, stderr } = await home.run(["version", "--check"]);
    assert.equal(code, 1, `version --check through a proxy that refuses: ${stderr}`);
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.match(calls[0]!, /^CONNECT api\.github\.com:443/);
  });

  test("with update_check on, kman asks GitHub as it starts, and nobody else", async (t) => {
    const { calls, env } = await recordingProxy(t);
    const home = (await installed(t)).with(env);
    await home.appendConfig("update_check: true\n");
    const { server, api } = await serveWithAdmin(t, home);
    await eventually(() => calls.length > 0 || undefined, "kman never asked GitHub", { timeout: 10_000 });
    assert.equal((await api.updateStatus()).enabled, true);
    // The failed check does not stop kman: plain kman still finds the dashboard.
    const { stdout } = await home.with({ KMAN_ADMIN_URL: `http://${server.admin}` }).mustRun();
    assert.ok(stdout.includes("kman.localhost") && stdout.includes("/ui/"), stdout);
    assert.equal(calls.length, 1, JSON.stringify(calls));
    assert.match(calls[0]!, /^CONNECT api\.github\.com:443/);
  });
});
