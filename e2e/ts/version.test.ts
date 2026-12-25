import assert from "node:assert/strict";
import { Home } from "./lib/kman.ts";
import { runProgram } from "./lib/program.ts";
import { repo } from "./lib/repo.ts";
import { group, type T } from "./lib/suite.ts";

/** What git says of the checkout this suite is in. */
async function git(t: T, ...args: string[]): Promise<string> {
  const ran = await runProgram("git", args, { cwd: repo, env: process.env }).catch(() => t.skip("git is not installed"));
  if (ran.code !== 0) t.skip(`not a git checkout: ${ran.stderr}`);
  return ran.stdout.trim();
}

group("version", (test) => {
  // Of the kman under test, which must have been built from this checkout as it is now.
  test("version names the commit and its date", async (t) => {
    const commit = await git(t, "rev-parse", "HEAD");
    const committed = new Date(Number(await git(t, "log", "-1", "--format=%ct")) * 1000);
    const { stdout } = await (await Home.create(t)).mustRun("version");
    const lines = stdout.trim().split("\n");
    assert.equal(lines.length, 3, stdout);
    assert.ok(lines[0]!.startsWith("kman "), lines[0]);
    assert.ok(lines[1]!.startsWith(`commit: ${commit}`), `${lines[1]}, want ${commit}: was this kman built from HEAD?`);
    assert.equal(lines[2], `built:  ${committed.toISOString().replace(".000Z", "Z")}`, "want the commit's date");
  });
});
