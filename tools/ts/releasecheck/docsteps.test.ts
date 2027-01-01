import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { root, runScript, slug, tempDir } from "./repo.ts";
import { one, readUnit } from "./unit.ts";

// CI runs a doc's steps exactly as written: the sh blocks between <!-- name:begin --> and <!-- name:end -->.
const doc = `# Install

\`\`\`sh
echo not-a-step
\`\`\`

<!-- install:begin -->

First:

\`\`\`sh
echo one
\`\`\`

Then:

\`\`\`sh
echo two
\`\`\`

<!-- install:end -->

<!-- other:begin -->
\`\`\`sh
echo other
\`\`\`
<!-- other:end -->
`;

test("doc steps prints the marked blocks only", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "install.md"), doc);
  const { ok, stdout } = runScript(dir, "doc-steps.sh", ["install.md", "install"]);
  assert.deepEqual([ok, stdout], [true, "echo one\necho two\n"]);
});

test("doc steps fails without the block", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "install.md"), doc);
  assert.ok(!runScript(dir, "doc-steps.sh", ["install.md", "missing"]).ok);
});

// SPEC §3's Docker steps, as the operator guide gives them and as the snapshot job runs them.
test("the docker guide gives the specs docker steps", () => {
  const { ok, stdout } = runScript(root, "doc-steps.sh", ["docs/operator-guide/docker.md", "compose"]);
  assert.deepEqual([ok, stdout], [true, `docker run --rm ghcr.io/${slug} keygen > master.key\ndocker compose up -d\n`]);
});

// The encrypted key where LoadCredentialEncrypted= reads it, then starting the unit so serve sets up /var/lib/kman.
test("the systemd guide sets up what the unit expects", () => {
  const { ok, stdout } = runScript(root, "doc-steps.sh", ["docs/operator-guide/systemd.md", "systemd"]);
  assert.ok(ok);
  const credential = one(readUnit(), "Service", "LoadCredentialEncrypted").split(":")[1];
  assert.ok(stdout.includes(`systemd-creds encrypt --name=master.key - ${credential}`), stdout);
  assert.ok(stdout.includes("systemctl enable --now kman"), stdout);
  assert.ok(!stdout.includes("sudo"), "the steps run as root, as CI runs them; say so in the text instead of sudo");
});
