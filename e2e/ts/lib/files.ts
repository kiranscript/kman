// What kman leaves on disk.
import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { windows } from "./suite.ts";

/** Every file under dir, by its path from there, sorted. */
export async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

/** Checks that path exists with these permission bits, where the system has them. */
export async function wantMode(path: string, mode: number): Promise<void> {
  const got = (await stat(path)).mode & 0o777;
  if (!windows) assert.equal(got.toString(8), mode.toString(8), `the mode of ${path}`);
}
