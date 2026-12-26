import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { selfSigned } from "./lib/cert.ts";
import { send } from "./lib/http.ts";
import { installed, type Home } from "./lib/kman.ts";
import { unixSocketPath } from "./lib/servers.ts";
import { group, windows } from "./lib/suite.ts";

const loopback = "admin_listen: 127.0.0.1:0";

/** Moves master.key into the data directory, points kman.yaml at it, and returns its path. */
async function moveKeyIntoDataDir(home: Home): Promise<string> {
  const [from, to] = [join(home.configDir, "master.key"), join(home.dataDir, "master.key")];
  await rename(from, to);
  await home.editConfig(`master_key_file: ${from}`, `master_key_file: ${to}`);
  return to;
}

/** addr on 127.0.0.1, whatever address it is bound to. */
const local = (addr: string): string => `127.0.0.1:${addr.slice(addr.lastIndexOf(":") + 1)}`;

group("refuse", (test) => {
  test("a master key inside the data directory is refused", async (t) => {
    const home = await installed(t);
    await moveKeyIntoDataDir(home);
    await home.refused("inside the data directory");
  });

  test("a master key reached through a symlink into the data directory is refused", async (t) => {
    if (windows) t.skip("symlinks need privileges on Windows");
    const home = await installed(t);
    const key = await moveKeyIntoDataDir(home);
    const link = join(home.configDir, "link.key");
    await symlink(key, link);
    await home.editConfig(`master_key_file: ${key}`, `master_key_file: ${link}`);
    await home.refused("inside the data directory");
  });

  test("a key file from the environment inside the data directory is refused", async (t) => {
    const home = await installed(t);
    const key = join(home.dataDir, "master.key");
    await rename(join(home.configDir, "master.key"), key);
    await home.with({ KMAN_MASTER_KEY_FILE: key }).refused("inside the data directory");
  });

  test("a key in the data directory starts, with a warning, when it is allowed", async (t) => {
    const home = await installed(t);
    await moveKeyIntoDataDir(home);
    await home.appendConfig("allow_key_in_data_dir: true\n");
    const server = await home.serve();
    assert.match(server.logs, /inside the data directory/);
  });

  for (const state of ["missing", "empty"]) {
    test(`a data directory that is ${state} is never initialised`, async (t) => {
      const home = await installed(t);
      await rm(home.dataDir, { recursive: true });
      if (state === "empty") await mkdir(home.dataDir, { mode: 0o700 });
      await home.refused("holds no kman database");
      assert.ok(!existsSync(join(home.dataDir, "kman.db")), "kman serve created a database");
    });
  }

  for (const addr of ["0.0.0.0:0", ":0", `"[::]:0"`, "example.com:0"]) {
    test(`plain HTTP on the public admin address ${addr} is refused`, async (t) => {
      const home = await installed(t);
      await home.editConfig(loopback, `admin_listen: ${addr}`);
      await home.refused("not a loopback address");
    });
  }

  test("plain HTTP on a public admin address is served when it is enabled", async (t) => {
    const home = await installed(t);
    await home.editConfig(loopback, "admin_listen: 0.0.0.0:0");
    await home.appendConfig("allow_plain_http: true\n");
    const server = await home.serve();
    assert.ok((await send(local(server.admin), "/")).status > 0);
  });

  test("TLS is served on both listeners, on a public admin address", async (t) => {
    const home = await installed(t);
    const { cert, certFile, keyFile } = await selfSigned(home.root);
    const pair = `    cert_file: ${certFile}\n    key_file: ${keyFile}\n`;
    await home.editConfig(loopback, "admin_listen: 0.0.0.0:0");
    await home.appendConfig(`tls:\n  admin:\n${pair}  proxy:\n${pair}`);
    const server = await home.serve();
    for (const addr of [server.proxy, server.admin]) assert.ok((await send(local(addr), "/", { ca: cert })).status > 0);
  });

  test("the admin listener binds to a private Unix socket", async (t) => {
    if (windows) t.skip("Unix socket permissions are POSIX");
    const home = await installed(t);
    const socket = await unixSocketPath(t);
    await home.editConfig(loopback, `admin_listen: unix:${socket}`);
    const server = await home.serve();
    assert.equal(server.admin, `unix:${socket}`);
    assert.equal((await stat(socket)).mode & 0o777, 0o600);
    assert.ok((await send(server.admin, "/")).status > 0);
  });
});
