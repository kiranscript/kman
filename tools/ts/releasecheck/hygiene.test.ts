import assert from "node:assert/strict";
import { test } from "node:test";
import { actionOf, read, readWorkflow, trackedFiles, workflowNames } from "./repo.ts";

// A pinned action names a full commit SHA and, for Dependabot and readers, the version it stands for:
// "uses: owner/repo@<40 hex> # v1.2.3".
const pinned = /^\s*-?\s*uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s*v\d+(\.\d+)*\s*$/;

test("every action is pinned by commit SHA", () => {
  const loose = workflowNames().flatMap((name) =>
    read(`.github/workflows/${name}`)
      .split("\n")
      .map((line, i) => ({ line, at: `${name}:${i + 1}: ${line.trim()}` }))
      .filter(({ line }) => /^\s*(- )?\s*uses:/.test(line))
      .filter(({ line }) => !/uses:\s*\.\//.test(line)) // a local action is pinned by the checkout
      .filter(({ line }) => !pinned.test(line))
      .map(({ at }) => at),
  );
  assert.deepEqual(loose, []);
});

// Scorecard's Token-Permissions check: read-only at the top level, and every write granted to the one job that needs it.
test("every workflow defaults to read only permissions", () => {
  for (const name of workflowNames()) {
    const { permissions } = readWorkflow(name);
    assert.ok(typeof permissions === "object" && permissions !== null, `${name}: top-level permissions = ${JSON.stringify(permissions)}, want a map of read-only scopes`);
    for (const [scope, level] of Object.entries(permissions)) assert.ok(level === "read" || level === "none", `${name}: ${scope}: ${level}`);
  }
});

// harden-runner audits each job's network egress. It must be the first step, so it sees everything the job does, and in
// audit mode, so it never blocks.
test("every job starts with harden runner in audit mode", () => {
  for (const name of workflowNames()) {
    for (const [id, { steps }] of Object.entries(readWorkflow(name).jobs)) {
      assert.ok(steps.length > 0, `${name}: job ${id} has no steps`);
      assert.deepEqual([actionOf(steps[0]), steps[0].with["egress-policy"]], ["step-security/harden-runner", "audit"], `${name}: job ${id}`);
    }
  }
});

// A committed .pyc is a binary nobody reviewed that Python trusts, and it changes with the interpreter. The SDK e2e
// snippets run under Python, which writes them next to the snippets.
test("no interpreter cache is committed", (t) => {
  assert.ok(read(".gitignore").includes("__pycache__/"), ".gitignore has no __pycache__/ rule");
  const files = trackedFiles();
  if (!files) return t.skip("not a git checkout");
  assert.deepEqual(files.filter((file) => file.includes("__pycache__/") || file.endsWith(".pyc")), []);
});
