// The repository around the suite: its scripts, its docs and the steps they give.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Home } from "./kman.ts";
import { runProgram, type Ran } from "./program.ts";

export const repo = join(import.meta.dirname, "..", "..", "..");

/**
 * The sh lines a doc gives between its <!-- name:begin --> and <!-- name:end -->
 * markers, as scripts/doc-steps.sh prints them. CI's release-snapshot job reads the
 * Docker and systemd guides the same way.
 */
export async function docSteps(doc: string, name: string): Promise<string[]> {
  const { stdout, stderr, code } = await runProgram("sh", [join(repo, "scripts", "doc-steps.sh"), join(repo, doc), name], { env: process.env });
  assert.equal(code, 0, `doc-steps ${doc} ${name}:\n${stderr}`);
  return stdout.split("\n").filter((line) => line.trim() !== "");
}

/** Runs lines in home as one sh script that stops at its first failure, which there must not be. */
export async function runSteps(home: Home, lines: string[]): Promise<Ran> {
  const ran = await runProgram("sh", ["-e", "-c", lines.join("\n")], { cwd: home.root, env: home.env, timeout: 60_000 });
  assert.equal(ran.code, 0, `the lines ${JSON.stringify(lines)} exited ${ran.code}\nstdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  return ran;
}
