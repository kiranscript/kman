import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { type Ran, runScript, slug, tempDir } from "./repo.ts";

const changelog = `# Changelog

## [Unreleased]

- Not yet.

## [0.2.0-rc.1] - 2026-12-01

- Detect.

## [0.1.0] - 2026-11-20

### Added

- Contain.

[0.1.0]: https://github.com/${slug}/releases/tag/v0.1.0
`;

function notes(t: TestContext, tag: string, text: string): Ran {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "CHANGELOG.md"), text);
  return runScript(dir, "release-notes.sh", [tag, "CHANGELOG.md"]);
}

test("release notes are the tags changelog section", (t) => {
  const stable = notes(t, "v0.1.0", changelog);
  assert.deepEqual([stable.ok, stable.stdout], [true, "### Added\n\n- Contain.\n"]);
  const candidate = notes(t, "v0.2.0-rc.1", changelog);
  assert.deepEqual([candidate.ok, candidate.stdout], [true, "- Detect.\n"]);
});

// A tag without a final section fails the release before anything is built.
test("release notes fail without a section", (t) => {
  for (const tag of ["v0.3.0", "v0.1", "Unreleased"]) assert.ok(!notes(t, tag, changelog).ok, tag);
  assert.ok(!notes(t, "v0.2.0-rc.1", changelog.replace("- Detect.\n", "")).ok, "an empty section");
});
