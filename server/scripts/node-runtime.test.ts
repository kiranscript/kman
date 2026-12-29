import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readRuntime, signer } from "./node-runtime.ts";

test("the pinned executables are those of the pinned Node, one for each target", () => {
  const { engines } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as { engines: { node: string } };
  const { version, sha256 } = readRuntime();
  assert.equal(version, engines.node);
  assert.deepEqual(Object.keys(sha256), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]);
  for (const sum of Object.values(sha256)) assert.match(sum, /^[0-9a-f]{64}$/);
});

test("the signer of the checksums is the primary key of the one good signature", () => {
  const good = "[GNUPG:] NEWSIG\n[GNUPG:] VALIDSIG 890C 2026-12-17 1797527458 0 4 0 1 8 01 5BE8\n";
  assert.equal(signer(good), "5BE8");
  assert.equal(signer("[GNUPG:] NEWSIG\n[GNUPG:] BADSIG 890C somebody\n"), undefined);
  assert.equal(signer(good + good), undefined);
});
