// JSON read and written the way the price table needs it: numbers keep their text, because prices and limits are 64-bit
// integers that pass 2^53, and a value of the wrong kind is refused, so that a dataset whose format changed is noticed.

// A number, as its file writes it.
export class NumberText {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export type Value = null | boolean | string | NumberText | Value[] | { [name: string]: Value };

export function parseJSON(raw: Buffer): Value {
  const keepNumbers = (_name: string, value: unknown, context?: { source: string }): unknown => (typeof value === "number" ? new NumberText(context!.source) : value);
  return JSON.parse(raw.toString("utf8"), keepNumbers) as Value;
}

// The value isn't of the kind its reader expects.
export class WrongKind extends Error {}

function wrong(value: Value, want: string): never {
  const found = value instanceof NumberText ? value.text : Array.isArray(value) ? "a list" : typeof value === "object" ? "an object" : JSON.stringify(value);
  throw new WrongKind(`found ${found} where ${want} belongs`);
}

// Each reader takes null for a value that isn't there.

export function text(value: Value | undefined): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : wrong(value, "text");
}

export function flag(value: Value | undefined): boolean {
  if (value === undefined || value === null) return false;
  return typeof value === "boolean" ? value : wrong(value, "true or false");
}

export function float(value: Value | undefined): number {
  if (value === undefined || value === null) return 0;
  const number = value instanceof NumberText ? Number(value.text) : NaN;
  return Number.isFinite(number) ? number : wrong(value, "a number");
}

// A signed 64-bit integer. 1.0 and 1e6 are not written as one, and are refused.
export function integer(value: Value | undefined): bigint {
  if (value === undefined || value === null) return 0n;
  if (!(value instanceof NumberText) || !/^-?\d+$/.test(value.text)) return wrong(value, "a whole number");
  const number = BigInt(value.text);
  return BigInt.asIntN(64, number) === number ? number : wrong(value, "a 64-bit number");
}

// A reader for a value whose absence means something other than zero.
export function optional<T>(read: (value: Value) => T): (value: Value | undefined) => T | undefined {
  return (value) => (value === undefined || value === null ? undefined : read(value));
}

export function list(value: Value | undefined): Value[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : wrong(value, "a list");
}

// An object whose names are data, such as model ids.
export function entries(value: Value | undefined): [string, Value][] {
  if (value === undefined || value === null) return [];
  if (typeof value !== "object" || Array.isArray(value) || value instanceof NumberText) return wrong(value, "an object");
  return Object.entries(value);
}

// An object with these fields, whose names may be in any case. Others are ignored, or refused when strict.
export function fields<Name extends string>(value: Value | undefined, names: readonly Name[], strict = false): Partial<Record<Name, Value>> {
  const out: Partial<Record<Name, Value>> = {};
  for (const [name, field] of entries(value)) {
    const known = names.find((n) => n === name) ?? names.find((n) => n === name.toLowerCase());
    if (known !== undefined) out[known] = field;
    else if (strict) throw new WrongKind(`unknown field ${JSON.stringify(name)}`);
  }
  return out;
}

// What read returns, or undefined when the value isn't of the kind it expects.
export function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (err) {
    if (err instanceof WrongKind) return undefined;
    throw err;
  }
}

// Text as the table writes it: the characters HTML minds are escaped.
export function quoted(s: string): string {
  return JSON.stringify(s.toWellFormed()).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Names in the order of their UTF-8 bytes, which is the table's order.
export function byBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function sortedNames(names: Iterable<string>): string[] {
  return [...names].sort(byBytes);
}
