import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { read, root } from "./repo.ts";

// docs/v0.1.0-done.md checks every item of M1's done criteria (SPEC, Milestones) off against a test: one section per
// criterion, the criterion quoted exactly, and the evidence as `path::TestName` (a test that must exist) or `path` (a
// file that must). This holds the page to the spec and to the tree, so a renamed test or a new criterion fails CI
// instead of leaving the page quietly wrong.
test("every M1 done criterion is checked against a test that exists", () => {
  const list = read("SPEC.md").split("### M1 Contain\n")[1]?.split("**Done when:**")[1]?.split("\n### ")[0];
  assert.ok(list, "SPEC.md has no M1 section with a Done when list");
  const criteria = list.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  assert.ok(criteria.length >= 7, `found ${criteria.length} done criteria in SPEC.md, want at least 7`);

  const sections = read("docs/v0.1.0-done.md").split("\n## ").slice(1);
  for (const criterion of criteria) {
    const section = sections.findLast((s) => s.includes(`> ${criterion}\n`));
    assert.ok(section, `docs/v0.1.0-done.md has no section quoting the criterion ${criterion}`);
    const evidence = [...section.matchAll(/^- `([^`\s]+)`/gm)].map(([, ref]) => ref);
    assert.ok(evidence.length > 0, `${criterion}: no test or file as evidence`);
    for (const ref of evidence) assert.ok(evidenceExists(ref), `${criterion}: ${ref} does not exist`);
  }
  assert.equal(sections.length, criteria.length);
});

function evidenceExists(ref: string): boolean {
  const [file, name] = ref.split("::");
  if (!fs.existsSync(path.join(root, file))) return false;
  return name === undefined || read(file).split("\n").some((line) => line.startsWith(`func ${name}(`));
}
