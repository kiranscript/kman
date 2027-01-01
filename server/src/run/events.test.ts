// The events of the built executable: what it stores of each request, whatever ends it.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import { request } from "../../testing/dashboard.ts";

// An install whose keys have these policies, on an upstream that answers this way.
async function behindKman(t: TestContext, answer: http.RequestListener, ...policies: string[]) {
  const server = http.createServer((req, res) => void req.resume().on("end", () => answer(req, res)));
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  const home = install(t, "v0.4.0.db");
  const secrets = adoptOpenAI(home, { host: "127.0.0.1", port: (server.address() as AddressInfo).port, tls: false }, ...policies);
  return { home, secrets };
}

function stored(home: Install): string[] {
  const db = new DatabaseSync(path.join(home.data, "kman.db"), { timeout: 5000, readOnly: true });
  try {
    return db.prepare("SELECT operation FROM events WHERE operation LIKE '%/v1/n%' ORDER BY id").all().map((row) => row["operation"] as string);
  } finally {
    db.close();
  }
}

const anyPath = '{"allowed_paths":["* /**"]}';
const ok: http.RequestListener = (_req, res) => void res.end("{}");
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("however kman ends", { concurrency: true }, () => {
  test("a kman that stops saves the event of every request, also of those it cuts off", { timeout: 60_000, skip: process.platform === "win32" && "it can only be killed there" }, async (t) => {
    const { home, secrets: [secret] } = await behindKman(t, (req, res) => (req.url === "/v1/n/open" ? void res.write("x") : ok(req, res)), anyPath);
    const kman = serve(t, home);
    const address = await kman.address("proxy");
    const headers = { Authorization: `Bearer ${secret}` };
    const cut = request(address, "/v1/n/open", { headers }).catch(() => "cut");
    for (let i = 0; i < 3; i++) await request(address, `/v1/n/${i}`, { headers });
    assert.equal(await kman.stop(), 0);
    assert.equal(await cut, "cut");
    assert.deepEqual(stored(home), ["GET /v1/n/0", "GET /v1/n/1", "GET /v1/n/2", "GET /v1/n/open"]);
    assert.doesNotMatch(kman.log, /level=(WARN|ERROR) msg=".*(event|saved)/);
  });

  test("a kman that is killed has the events of more than 5 seconds ago", { timeout: 60_000 }, async (t) => {
    const { home, secrets: [secret] } = await behindKman(t, ok, anyPath);
    const kman = serve(t, home);
    const address = await kman.address("proxy");
    const began = performance.now();
    const ended: number[] = [];
    while (performance.now() - began < 7000) {
      await request(address, `/v1/n/${ended.length}`, { headers: { Authorization: `Bearer ${secret}` } });
      ended.push(performance.now());
      await later(20);
    }
    const killed = performance.now();
    kman.child.kill("SIGKILL");
    await kman.exited;
    const kept = stored(home);
    const old = ended.filter((at) => killed - at > 5200); // with some time for a busy PC
    t.diagnostic(`${kept.length} of ${ended.length} events kept, ${old.length} of them had to be`);
    assert.ok(old.length > 10 && kept.length >= old.length, `${kept.length} kept`);
    assert.deepEqual(kept, kept.map((_, i) => `GET /v1/n/${i}`));
  });
});
