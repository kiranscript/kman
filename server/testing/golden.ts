// The results Go recorded in golden/ (golden/README.md says what each file holds).
import fs from "node:fs";

export type Text = string | { base64: string } | { repeat: string; times: number } | Text[];
export type Refusal = { error: Text; go_json_error?: boolean };

export function golden<T>(topic: string): T {
  return JSON.parse(fs.readFileSync(new URL(`../../golden/data/${topic}.json`, import.meta.url), "utf8")) as T;
}

export function bytes(t: Text): Buffer {
  if (typeof t === "string") return Buffer.from(t);
  if (Array.isArray(t)) return Buffer.concat(t.map(bytes));
  return "base64" in t ? Buffer.from(t.base64, "base64") : Buffer.from(t.repeat.repeat(t.times));
}

// The bytes of a string that decodeUTF8 made with "keep".
export function encoded(s: string): Buffer {
  return Buffer.concat(Array.from(s, (c) => (/^[\udc80-\udcff]$/.test(c) ? Buffer.from([c.charCodeAt(0) & 0xff]) : Buffer.from(c))));
}

// The message of what fn throws, or undefined when it throws nothing.
export function refusal(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return undefined;
}

// A GeoIP database that golden/data/geoip.json holds, by its case's name.
export function databaseOf(name: string): Uint8Array<ArrayBuffer> {
  const cases = Object.values(golden<Record<string, { name: string; database: Text }[]>>("geoip")).flat();
  return new Uint8Array(bytes(cases.find((c) => c.name === name)!.database));
}
