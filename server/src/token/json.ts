// JSON read as Go's encoding/json reads it, for what JSON.parse gets wrong: fields given twice, integers past 2^53,
// numbers whose text matters, and bytes that are not UTF-8. It is here because every module may import this one.
import { isUtf8 } from "node:buffer";
import { quote } from "./text.ts";

export type Value =
  | { type: "object"; members: [name: string, value: Value][] }
  | { type: "array"; items: Value[] }
  | { type: "string"; text: string }
  | { type: "number"; text: string } // as it was written
  | { type: "boolean"; value: boolean }
  | { type: "null" };

const maxDepth = 10_000;
const scalar = /(?:-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null)/y;

// Reads the value that text starts with, and where it ends. What follows it is the caller's to judge. It holds its own
// stack, so text nested deep can't overflow the program's.
export function readJSON(text: string): { value: Value; end: number } {
  const open: Extract<Value, { type: "object" | "array" }>[] = [];
  let at = 0;
  let name = "";

  const skip = () => {
    while (at < text.length && isSpace(text.charCodeAt(at))) at++;
  };
  const wrong = () => new Error(at < text.length ? `invalid JSON at ${quote(String.fromCodePoint(text.codePointAt(at)!))}` : "the JSON ends too soon");
  const expect = (c: string) => {
    skip();
    if (text[at] !== c) throw wrong();
    at++;
  };
  const string = () => {
    let end = at + 1;
    while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
    if (end >= text.length) {
      at = text.length;
      throw wrong();
    }
    const value = unquote(text.slice(at, end + 1));
    if (value === undefined) throw new Error("invalid JSON in a string");
    at = end + 1;
    return value;
  };
  const memberName = () => {
    skip();
    if (text[at] !== '"') throw wrong();
    name = string();
    expect(":");
  };

  for (;;) {
    skip();
    let value: Value;
    const c = text[at];
    if (c === "{" || c === "[") {
      if (open.length === maxDepth) throw new Error("the JSON is nested too deep");
      const container: (typeof open)[number] = c === "{" ? { type: "object", members: [] } : { type: "array", items: [] };
      const parent = open.at(-1);
      if (parent) add(parent, name, container);
      at++;
      skip();
      if (text[at] !== (c === "{" ? "}" : "]")) {
        open.push(container);
        if (c === "{") memberName();
        continue;
      }
      at++;
      value = container;
    } else {
      if (c === '"') value = { type: "string", text: string() };
      else {
        scalar.lastIndex = at;
        const word = scalar.exec(text)?.[0];
        if (word === undefined) throw wrong();
        at += word.length;
        value = word === "null" ? { type: "null" } : word === "true" || word === "false" ? { type: "boolean", value: word === "true" } : { type: "number", text: word };
      }
      const parent = open.at(-1);
      if (parent) add(parent, name, value);
    }
    // The value is whole, and may be the last of what holds it.
    for (;;) {
      const parent = open.at(-1);
      if (!parent) return { value, end: at };
      skip();
      if (text[at] === ",") {
        at++;
        if (parent.type === "object") memberName();
        break;
      }
      if (text[at] !== (parent.type === "object" ? "}" : "]")) throw wrong();
      at++;
      value = open.pop()!;
    }
  }
}

function add(parent: Extract<Value, { type: "object" | "array" }>, name: string, value: Value): void {
  if (parent.type === "object") parent.members.push([name, value]);
  else parent.items.push(value);
}

// The name as Go compares a field's: letters match in either case.
export const foldName = (name: string) => name.toLowerCase().replaceAll("\u017f", "s");

// The string that a quoted JSON string holds, or undefined when it is no good one.
export function unquote(quoted: string): string | undefined {
  try {
    // Half of a surrogate pair is no character, and Go reads it as U+FFFD.
    return (JSON.parse(quoted) as string).toWellFormed();
  } catch {
    return undefined;
  }
}

// Text from bytes, with U+FFFD for each byte that is not UTF-8, as Go has it: Node puts one for a run of them. With
// "keep", such a byte b becomes U+DC00 + b instead, which no real text holds, so that texts that differ stay different.
export function decodeUTF8(b: Buffer, invalid: "replace" | "keep" = "replace"): string {
  const text = b.toString("utf8");
  if (!text.includes("\ufffd") || isUtf8(b)) return text;
  const units = new Uint16Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; ) {
    const lead = b[i];
    const size = lead < 0x80 ? 1 : lead < 0xc2 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf5 ? 4 : 0;
    let code = size === 1 ? lead : lead & (0x7f >> size);
    let good = size > 0 && i + size <= b.length;
    for (let j = 1; good && j < size; j++) {
      good = (b[i + j] & 0xc0) === 0x80;
      code = (code << 6) | (b[i + j] & 0x3f);
    }
    // Longer than it need be, half of a surrogate pair, or past the last character.
    if ((size === 3 && (code < 0x800 || (code >= 0xd800 && code < 0xe000))) || (size === 4 && (code < 0x10000 || code > 0x10ffff))) good = false;
    if (!good) {
      units[n++] = invalid === "keep" ? 0xdc00 + lead : 0xfffd;
      i++;
      continue;
    }
    if (code > 0xffff) {
      units[n++] = 0xd7c0 + (code >> 10);
      units[n++] = 0xdc00 + (code & 0x3ff);
    } else units[n++] = code;
    i += size;
  }
  return Buffer.from(units.buffer, 0, 2 * n).toString("utf16le");
}

// What follows reads JSON in place, as bytes, for bodies too large to be held twice.

export const isSpace = (byte: number) => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

export function skipSpace(b: Buffer, i: number): number {
  while (i < b.length && isSpace(b[i])) i++;
  return i;
}

// Finds a byte again and again, further on each time, with native searches. It keeps what it found while that is still
// ahead, so the whole of the text is searched only once however often it is asked.
export class Finder {
  readonly #b: Buffer;
  readonly #byte: number;
  #found = -1;

  constructor(b: Buffer, byte: number) {
    this.#b = b;
    this.#byte = byte;
  }

  // The first place at or after i, or the length of the text when there is none.
  next(i: number): number {
    if (this.#found < i) {
      const at = this.#b.indexOf(this.#byte, i);
      this.#found = at < 0 ? this.#b.length : at;
    }
    return this.#found;
  }
}

// How far to look a byte at a time before searching natively. A search costs as much to start as reading a few bytes, and
// text such as code has an escape every few characters.
const near = 24;

// Finds where strings end.
export class Strings {
  readonly #b: Buffer;
  readonly #quotes: Finder;
  readonly #escapes: Finder;

  constructor(b: Buffer) {
    this.#b = b;
    this.#quotes = new Finder(b, 0x22);
    this.#escapes = new Finder(b, 0x5c);
  }

  // The first quote or backslash at or after i, or the length of the text when there is none.
  stop(i: number): number {
    for (const far = Math.min(i + near, this.#b.length); i < far; i++) if (this.#b[i] === 0x22 || this.#b[i] === 0x5c) return i;
    return Math.min(this.#quotes.next(i), this.#escapes.next(i));
  }

  // The closing quote of the string that opens at i, or -1. An escape is skipped, good or not.
  end(i: number): number {
    for (i = this.stop(i + 1); i < this.#b.length; i = this.stop(i + 2)) if (this.#b[i] === 0x22) return i;
    return -1;
  }
}

// JSON as Go writes it, safe to put in a page.
export const writeJSON = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
