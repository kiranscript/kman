import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

const internal = path.join(import.meta.dirname, "..", "..", "internal");

// A directory of the test's own, gone when it ends.
export function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-test-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      if (process.platform !== "win32") throw err; // it can't delete what is still open
    }
  });
  return dir;
}

export function write(dir: string, name: string, content: string | Uint8Array): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

// The database each release left behind, and the master key they all have.
export const fixtures = fs.readdirSync(path.join(internal, "store", "fixtures")).filter((name) => name.endsWith(".db"));
export const fixtureKey = path.join(internal, "store", "fixturegen", "test-master.key");
export const fixture = (name: string): Buffer => fs.readFileSync(path.join(internal, "store", "fixtures", name));
