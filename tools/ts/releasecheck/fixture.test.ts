import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { actionOf, readJob, runScript, tempDir } from "./repo.ts";

const sqlite = "SQLite format 3\0 and the rest of the file";

// Whether scripts/check-fixture.sh passes a tag against a folder with these files.
function passes(t: TestContext, tag: string, files: Record<string, string>): boolean {
  const dir = tempDir(t);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  return runScript(dir, "check-fixture.sh", [tag, dir]).ok;
}

// SPEC §15, release checklist step 3: a tag with no committed fixture must not release.
test("a tag without a fixture fails the check", (t) => {
  assert.ok(passes(t, "v0.1.0", { "v0.1.0.db": sqlite }), "a tag with its fixture");
  for (const tag of ["v0.2.0", "v0.1.0-rc.1", "v0.1"]) assert.ok(!passes(t, tag, { "v0.1.0.db": sqlite }), `${tag} has no fixture`);
  assert.ok(!passes(t, "v0.1.0", { "v0.1.0.db": "" }), "an empty fixture");
  assert.ok(!passes(t, "v0.1.0", { "v0.1.0.db": "just text, long enough to look real" }), "a fixture that is not a database");
});

// Before anything is built or published, so that a missing fixture leaves nothing to clean up.
test("the release job checks the fixture before building", () => {
  const { steps } = readJob("release.yml", "release");
  const check = steps.findIndex((step) => step.run.includes("scripts/check-fixture.sh"));
  const build = steps.findIndex((step) => actionOf(step) === "goreleaser/goreleaser-action");
  assert.ok(check >= 0, "the release job never runs scripts/check-fixture.sh");
  assert.ok(steps[check].run.includes('"$TAG"'), "it does not check the pushed tag");
  assert.ok(build > check, `the fixture check is step ${check}, GoReleaser step ${build}`);
});
