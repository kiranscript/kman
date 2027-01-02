// What a request says it will cost, and how it asks for its usage to be reported.
import { decodeUTF8, isSpace, skipSpace, Strings, unquote } from "../token/json.ts";

export type Asked = {
  // The request's top-level model, and whether there is one: without it, or with anything but a non-empty string, the
  // request can't be priced (SPEC §8: an unmetered request). A model's bytes that are not UTF-8 are kept apart
  // (decodeUTF8), so that it can't be taken for another.
  model: string;
  metered: boolean;
  // The most output the request allows itself, or 0 when it says nothing usable. It is the largest of the limits it
  // states, so that stating two of them can't shrink a reservation.
  maxTokens: number;
  serviceTier: string; // the tier asked for; Anthropic's fast mode is the "fast" tier
};

export const asksNothing: Readonly<Asked> = Object.freeze({ model: "", metered: false, maxTokens: 0, serviceTier: "" });

// Reads the top-level fields of a JSON request body. Only the top level counts: what the app wrote under messages or
// input is its content. It checks no more of the JSON than it must to find those fields: a body that isn't valid is
// refused by the upstream, which charges nothing for it.
export function ask(body: Buffer): Asked {
  let model: string | undefined;
  let maxTokens = 0;
  let serviceTier = "";
  eachField(body, (name, value) => {
    switch (name) {
      case "model":
        model = stringValue(value);
        break;
      case "max_tokens":
      case "max_completion_tokens":
      case "max_output_tokens":
        maxTokens = Math.max(maxTokens, tokenLimit(value));
        break;
      case "service_tier":
        serviceTier = stringValue(value) ?? serviceTier;
        break;
      case "speed":
        if (stringValue(value) === "fast") serviceTier = "fast";
        break;
    }
  });
  return { model: model ?? "", metered: Boolean(model), maxTokens, serviceTier };
}

// Conservative top-level request reader used for pre-forward spend reservations:
// - only honors the output-token parameter native to the profile and endpoint so an ignored field cannot shrink a reservation;
// - never lets service_tier downgrade Anthropic fast mode ("speed":"fast"), and falls back to "" (dearest tier) on conflicting or invalid service_tier values.
export function askForReservation(profile: "openai" | "anthropic", path: string, body: Buffer): Asked {
  let model: string | undefined;
  let maxTokens = 0;
  let ambiguousLimit = false;
  let fast = false;
  let badTier = false;
  const tiers = new Set<string>();
  const acceptLimit = (name: string): boolean => {
    if (profile === "anthropic") return name === "max_tokens";
    if (path === "") return name === "max_tokens" || name === "max_completion_tokens" || name === "max_output_tokens";
    if (path.endsWith("/responses") || path.endsWith("/responses/")) return name === "max_output_tokens";
    if (path.endsWith("/completions") || path.endsWith("/completions/")) return name === "max_tokens" || name === "max_completion_tokens";
    return false;
  };
  eachField(body, (name, value) => {
    switch (name) {
      case "model":
        model = stringValue(value);
        break;
      case "max_tokens":
      case "max_completion_tokens":
      case "max_output_tokens":
        if (acceptLimit(name)) {
          const limit = tokenLimit(value);
          if (limit === 0) ambiguousLimit = true;
          else maxTokens = Math.max(maxTokens, limit);
        }
        break;
      case "service_tier": {
        const tier = stringValue(value);
        if (tier === undefined) badTier = true;
        else tiers.add(tier);
        break;
      }
      case "speed":
        if (stringValue(value) === "fast") fast = true;
        break;
    }
  });
  let serviceTier = "";
  if (fast) serviceTier = tiers.size === 0 && !badTier ? "fast" : "";
  else if (!badTier && tiers.size === 1) serviceTier = [...tiers][0];
  return { model: model ?? "", metered: Boolean(model), maxTokens: ambiguousLimit ? 0 : maxTokens, serviceTier };
}

// The string a JSON value holds, or undefined for anything else.
function stringValue(raw: Buffer): string | undefined {
  if (raw.length < 2 || raw[0] !== 0x22) return undefined;
  return raw.includes(0x5c) ? unquote(decodeUTF8(raw)) : decodeUTF8(raw.subarray(1, -1), "keep");
}

// The largest count that is taken for one. It keeps a nonsense count from overflowing anything, and a count exact.
export const maxCount = 2 ** 53;

// A limit on output as a whole number of tokens, rounded up, or 0 for anything that isn't a sensible one.
function tokenLimit(raw: Buffer): number {
  const limit = parseFloat64(raw.toString("latin1"));
  return limit > 0 && limit <= maxCount ? Math.ceil(limit) : 0;
}

// A number as Go's strconv.ParseFloat reads it, or NaN. It takes more than JSON does: hexadecimal, underscores between
// digits, a sign or a point with nothing before it. An app may send any of them, and the upstream might take it.
function parseFloat64(text: string): number {
  const between = /^[+-]?0x/i.test(text) ? /(?<=[0-9a-f])_(?=[0-9a-f])/gi : /(?<=[0-9])_(?=[0-9])/g;
  const digits = text.replace(/^([+-]?0x)_/i, "$1").replace(between, ""); // an underscore still there fits no pattern
  // Each pattern can match a run of digits in one way only: with two, a long run takes time in the square of its length.
  if (/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(digits)) return Number(digits);
  const hex = /^([+-]?)0x([0-9a-f]*)(?:\.([0-9a-f]*))?p([+-]?[0-9]+)$/i.exec(digits);
  if (!hex) return NaN;
  const [, sign, whole, fraction = "", exponent] = hex;
  if (whole + fraction === "") return NaN;
  const value = Number(`0x${whole}${fraction}`);
  const power = Math.max(-1e5, Math.min(1e5, Number(exponent))) - 4 * fraction.length;
  // In steps, as 2 ** power alone may be past any number where the product isn't.
  const scaled = value === Infinity ? NaN : value * 2 ** Math.trunc(power / 2) * 2 ** (power - Math.trunc(power / 2));
  return sign === "-" ? -scaled : scaled;
}

// Calls visit with each member of a JSON object's top level, its name unescaped and its value raw, in order and
// repeats included. For anything that isn't an object it calls nothing. A value is a view of body.
function eachField(body: Buffer, visit: (name: string, value: Buffer) => void): void {
  const strings = new Strings(body);
  let i = skipSpace(body, 0);
  if (body[i] !== 0x7b) return;
  do {
    i = skipSpace(body, i + 1);
    if (body[i] !== 0x22) return;
    let end = strings.end(i);
    if (end < 0) return;
    const name = stringValue(body.subarray(i, end + 1));
    if (name === undefined) return;
    i = skipSpace(body, end + 1);
    if (body[i] !== 0x3a) return;
    i = skipSpace(body, i + 1);
    end = endOfValue(body, i, strings);
    if (end < 0) return;
    visit(name, body.subarray(i, end));
    i = skipSpace(body, end);
  } while (body[i] === 0x2c);
}

// The index just past the JSON value starting at i, or -1.
function endOfValue(b: Buffer, i: number, strings: Strings): number {
  let depth = 0;
  for (const start = i; i < b.length; i++) {
    switch (b[i]) {
      case 0x22:
        i = strings.end(i);
        if (i < 0) return -1;
        if (depth === 0) return i + 1;
        break;
      case 0x7b:
      case 0x5b:
        depth++;
        break;
      case 0x7d:
      case 0x5d:
        if (depth === 0) return -1;
        if (--depth === 0) return i + 1;
        break;
      default:
        if (depth > 0) break;
        // A number or a word, up to what ends one.
        while (i < b.length && b[i] !== 0x2c && b[i] !== 0x7d && b[i] !== 0x5d && !isSpace(b[i])) i++;
        return i === start ? -1 : i;
    }
  }
  return -1;
}

// Returns a request body that has stream_options.include_usage set, when it asks for a stream. An app's own false is
// overridden: a stream with no usage couldn't be metered, so that would be a way around a cap. A body that isn't a JSON
// object stays as it is, for the upstream to refuse.
//
// Usually the option is simply added, which leaves the app's bytes alone. Otherwise the body is rewritten, with its
// values unchanged, so that it doesn't hold the name twice.
export function askForUsage(body: Buffer): Buffer {
  const fields = fieldsOf(body);
  // Anything but false or null: an upstream may be lax about what it takes for true, and is sure to refuse the option if
  // it took this for false.
  const stream = fields.get("stream");
  if (!stream || is(stream, "false") || is(stream, "null") || !isJSON(body)) return body;
  const own = fields.get("stream_options");
  if (!own) return Buffer.concat([body.subarray(0, body.lastIndexOf(0x7d)), Buffer.from(',"stream_options":{"include_usage":true}}')]);
  if (own[0] !== 0x7b && !is(own, "null")) return body;
  const options = fieldsOf(own);
  if (is(options.get("include_usage"), "true")) return body;
  options.set("include_usage", Buffer.from("true"));
  fields.set("stream_options", objectOf(options));
  return objectOf(fields);
}

const is = (raw: Buffer | undefined, word: string) => raw?.length === word.length && raw.toString("latin1") === word;

function isJSON(body: Buffer): boolean {
  try {
    // One character a byte: it is as good JSON as the text is, and costs no decoding.
    JSON.parse(body.toString("latin1"));
    return true;
  } catch {
    return false;
  }
}

// An object's fields, the last of a repeated one. A name's bytes that are not UTF-8 are replaced.
function fieldsOf(object: Buffer): Map<string, Buffer> {
  const fields = new Map<string, Buffer>();
  eachField(object, (name, value) => fields.set(name.toWellFormed(), value));
  return fields;
}

// The object as Go's encoder writes a map: names in order, no space between, and each value otherwise as it was.
function objectOf(fields: Map<string, Buffer>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Array.from(fields, ([text, raw]) => [Buffer.from(text), raw]).sort(([a], [b]) => a.compare(b))) {
    parts.push(Buffer.from(`${parts.length === 0 ? "{" : ","}${JSON.stringify(name.toString()).replace(/[\u2028\u2029]/g, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"))}:`));
    withoutSpace(value, parts);
  }
  return Buffer.concat([...parts, Buffer.from("}")]);
}

// Adds the pieces of a JSON value that lie between the spaces outside its strings.
function withoutSpace(value: Buffer, parts: Buffer[]): void {
  const strings = new Strings(value);
  let from = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === 0x22) {
      i = strings.end(i);
      if (i < 0) break;
    } else if (isSpace(value[i])) {
      if (i > from) parts.push(value.subarray(from, i));
      from = i + 1;
    }
  }
  if (from < value.length) parts.push(value.subarray(from));
}
