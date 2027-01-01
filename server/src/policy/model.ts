import { isUtf8 } from "node:buffer";
import { decodeUTF8, isSpace, skipSpace, Strings, unquote } from "../token/json.ts";

// How deep a value may nest. Providers' bodies are a few levels.
const maxDepth = 64;

// Reads the top-level "model" of a JSON request body, the way every provider does. It is undefined when there is no model
// kman can be sure of: the body isn't a JSON object or is cut short, the model isn't a string, or a parser that reads the
// body differently would pick another model, because "model" is there twice or in other case (some parsers fold case), or
// because of invalid UTF-8. A model that can't be read can't be held to an allowlist, so to the policy that is an
// unmetered request.
//
// It walks the body without copying it whole, in time that grows with its length and no faster.
export function modelOf(body: Buffer): string | undefined {
  const strings = new Strings(body);
  let i = skipSpace(body, 0);
  if (body[i] !== 0x7b) return undefined;
  let value: Buffer | undefined; // the model's, as it is written
  i = skipSpace(body, i + 1);
  for (let first = true; body[i] !== 0x7d; first = false) {
    if (!first) {
      if (body[i] !== 0x2c) return undefined;
      i = skipSpace(body, i + 1);
    }
    if (body[i] !== 0x22) return undefined;
    const quote = endOfString(body, i, strings);
    if (quote < 0) return undefined;
    const name = nameOf(body.subarray(i, quote + 1));
    i = skipSpace(body, quote + 1);
    if (body[i] !== 0x3a) return undefined;
    i = skipSpace(body, i + 1);
    const end = endOfValue(body, i, strings);
    if (end < 0) return undefined;
    if (name !== "other") {
      if (name === "variant" || value) return undefined;
      value = body.subarray(i, end);
    }
    i = skipSpace(body, end);
  }
  if (skipSpace(body, i + 1) !== body.length || value?.[0] !== 0x22) return undefined;
  if (value.includes(0x5c)) return unquote(decodeUTF8(value));
  return isUtf8(value) ? value.toString("utf8", 1, value.length - 1) : undefined;
}

// What a quoted name is: "model", or that in other case or in escapes that are no good, or another name.
function nameOf(quoted: Buffer): "model" | "variant" | "other" {
  const escaped = quoted.includes(0x5c);
  if (!escaped && quoted.length !== '"model"'.length) return "other";
  const name = escaped ? unquote(decodeUTF8(quoted)) : quoted.toString("latin1", 1, quoted.length - 1);
  if (name === "model") return "model";
  return name === undefined || name.toLowerCase() === "model" ? "variant" : "other";
}

// The closing quote of the string that opens at i, or -1 when it has none or holds a control character.
function endOfString(b: Buffer, i: number, strings: Strings): number {
  const end = strings.end(i);
  // A long string is checked natively, and only one that isn't good JSON a byte at a time.
  if (end < 0 || (end - i > 256 && unquote(b.toString("latin1", i, end + 1)) !== undefined)) return end;
  for (let j = i + 1; j < end; j++) {
    if (b[j] === 0x5c) j++; // whatever is escaped is for the decoder
    else if (b[j] < 0x20) return -1;
  }
  return end;
}

// The index just past the JSON value that starts at i, or -1. It checks that brackets pair up and strings end, which is
// all it needs.
function endOfValue(b: Buffer, i: number, strings: Strings): number {
  if (b[i] === 0x22) return endOfString(b, i, strings) + 1 || -1;
  if (b[i] !== 0x7b && b[i] !== 0x5b) {
    const start = i;
    while (i < b.length && b[i] !== 0x2c && b[i] !== 0x7d && b[i] !== 0x5d && !isSpace(b[i])) {
      if (!inWord(b[i])) return -1;
      i++;
    }
    return i === start ? -1 : i;
  }
  const open: number[] = []; // what will close each
  for (; i < b.length; i++) {
    const c = b[i];
    if (c === 0x22) {
      i = endOfString(b, i, strings);
      if (i < 0) return -1;
    } else if (c === 0x7b || c === 0x5b) {
      if (open.length === maxDepth) return -1;
      open.push(c + 2);
    } else if (c === 0x7d || c === 0x5d) {
      if (open.pop() !== c) return -1;
      if (open.length === 0) return i + 1;
    }
  }
  return -1;
}

// What a number, true, false and null are made of.
const inWord = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x7a) || c === 0x2d || c === 0x2b || c === 0x2e || c === 0x45;
