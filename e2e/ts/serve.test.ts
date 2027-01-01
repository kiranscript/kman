import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { send } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { group, windows } from "./lib/suite.ts";

group("serve", (test) => {
  test("both listeners bind to loopback", async (t) => {
    const server = await (await installed(t)).serve();
    for (const addr of [server.proxy, server.admin]) {
      assert.match(addr, /^127\.0\.0\.1:\d+$/);
      assert.ok((await send(addr, "/")).status > 0);
    }
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`${signal} shuts kman down cleanly`, async (t) => {
      if (windows) t.skip("Windows cannot send SIGINT or SIGTERM to another process");
      const home = await installed(t);
      const server = await home.serve();
      server.signal(signal);
      assert.equal(await server.wait(), 0, `the exit code:\n${server.logs}`);
      assert.match(server.logs, /stopped/);
      // SQLite checkpoints and removes the WAL as the last connection closes.
      assert.ok(!existsSync(join(home.dataDir, "kman.db-wal")), "the WAL is still there: the store was not closed");
      assert.equal(await accepts(server.proxy), false, "the proxy still accepts connections after shutdown");
    });
  }
});

function accepts(addr: string): Promise<boolean> {
  const [host, port] = addr.split(":");
  return new Promise((resolve) => {
    const socket = connect({ host, port: Number(port), timeout: 1000 });
    const answer = (yes: boolean) => () => {
      socket.destroy();
      resolve(yes);
    };
    socket.on("connect", answer(true)).on("error", answer(false)).on("timeout", answer(false));
  });
}
