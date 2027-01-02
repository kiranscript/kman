// The systemd unit the packages ship (Node build), and the previous Go unit kept for upgrade tests until #326.
import assert from "node:assert/strict";
import { read } from "./repo.ts";

export const unitFile = "packaging/node/kman.service";
export const goUnitFile = "packaging/kman.service";
export const nodeUnitFile = unitFile;

// Section, then key, then its values in file order.
export type Unit = Record<string, Record<string, string[]>>;

export function readUnit(file = unitFile): Unit {
  const unit: Unit = {};
  let section: Record<string, string[]> | undefined;
  for (const [i, raw] of read(file).split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = unit[line.slice(1, -1)] = {};
      continue;
    }
    const at = line.indexOf("=");
    assert.ok(at > 0 && section, `${file}:${i + 1}: ${line} is not a key=value in a section`);
    (section[line.slice(0, at)] ??= []).push(line.slice(at + 1));
  }
  return unit;
}

// The single value of a key, which is set exactly once.
export function one(unit: Unit, section: string, key: string): string {
  const values = unit[section]?.[key] ?? [];
  assert.equal(values.length, 1, `[${section}] ${key} = ${JSON.stringify(values)}, want exactly one value`);
  return values[0];
}
