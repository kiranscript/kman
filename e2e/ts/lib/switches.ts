import { readFileSync } from "node:fs";
import { join } from "node:path";

/** What node-groups.json switches on for the Node build: "all" of a group, or the tests it names. */
export function readSwitches(): Record<string, "all" | string[]> {
  return JSON.parse(readFileSync(join(import.meta.dirname, "..", "node-groups.json"), "utf8")) as Record<string, "all" | string[]>;
}
