import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { filesUnder } from "./lib/files.ts";
import { Home } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

group("keygen", (test) => {
  test("keygen prints a fresh master key and stores nothing", async (t) => {
    const empty = await Home.create(t);
    const [config, data] = [join(empty.root, "XDG_CONFIG_HOME"), join(empty.root, "XDG_DATA_HOME")];
    for (const dir of [config, data]) await mkdir(dir, { mode: 0o700 });
    const home = empty.with({ XDG_CONFIG_HOME: config, XDG_DATA_HOME: data });

    const [first, second] = [await home.mustRun("keygen"), await home.mustRun("keygen")];
    assert.match(first.stdout, /^[A-Za-z0-9+/]{43}=\n$/, "want one line of base64");
    assert.equal(first.stderr + second.stderr, "");
    assert.equal(Buffer.from(first.stdout, "base64").length, 32, "the key's length in bytes");
    assert.notEqual(first.stdout, second.stdout, "two runs printed the same key");
    assert.deepEqual(await filesUnder(home.root), [], "keygen wrote files");
  });
});
