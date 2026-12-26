import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { errorCode, errorText, quote } from "./text.ts";

test("quoted text is as Go's %q writes it", () => {
  assert.equal(quote('a"\\\n\x1b\u00a0é\u200b🔑'), '"a\\"\\\\\\n\\x1b\\u00a0é\\u200b🔑"');
});

function failure(fn: () => void): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("it did not fail");
}

test("a system error reads as Go's do, and keeps its code when it is wrapped", () => {
  const file = path.resolve("/no/such/file"); // Windows names the drive too
  const err = failure(() => fs.readFileSync(file));
  assert.equal(errorText(err), `open ${file}: no such file or directory`);
  if (process.platform === "linux") assert.equal(errorText(failure(() => fs.readFileSync("/"))), "read is a directory");
  assert.equal(errorText(new Error("plain")), "plain");
  assert.equal(errorText("text"), "text");
  assert.equal(errorCode(new Error("wrapped", { cause: err })), "ENOENT");
  assert.equal(errorCode(new Error("plain")), undefined);
});

test("a connection that is refused says to what", async () => {
  const server = net.createServer().listen(0, "::1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  const [err] = (await once(net.connect(port, "::1"), "error", { signal: AbortSignal.timeout(5000) }).catch((e: Error) => [e])) as [Error];
  if (process.platform !== "win32") assert.equal(errorText(err), `dial tcp [::1]:${port}: connect: connection refused`);
});
