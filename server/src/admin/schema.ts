// The types of the admin API, each defined once: as what a request is checked against, as the TypeScript type of what it
// holds, as the JSON of an answer and an audit entry, and as the OpenAPI document. JSON is read and written as Go's
// encoding/json does, which is what clients of the API know.
import { foldName, type Value } from "../token/json.ts";
import { quote } from "../token/text.ts";

export type JSONSchema = { [name: string]: unknown };

type Codec<T> = {
  readonly kind: string; // what the value is called when it is not one
  zero(): T; // what a field that is not given holds
  decode(value: Value): T; // of anything but null, which leaves the zero value, except for JSON itself
  encode(value: T): string;
  describe(components: JSONSchema): JSONSchema;
};

// How a field is written when it holds nothing.
//   required: always there.
//   omitempty: its zero value is left out, and read again as the zero value.
//   optional: undefined is left out, so nothing given can be told from a zero value.
export type Mode = "required" | "omitempty" | "optional";

export class Schema<T, M extends Mode = "required"> {
  readonly codec: Codec<T>;
  readonly mode: M;
  readonly description: string;
  readonly mustGive: boolean; // what the document says; a field that is not given is no error in itself

  constructor(codec: Codec<T>, mode: M, description = "", mustGive = mode === "required") {
    [this.codec, this.mode, this.description, this.mustGive] = [codec, mode, description, mustGive];
  }

  doc(description: string): Schema<T, M> {
    return new Schema(this.codec, this.mode, description, this.mustGive);
  }

  get omitempty(): Schema<T, "omitempty"> {
    return new Schema(this.codec, "omitempty", this.description);
  }

  get optional(): Schema<T, "optional"> {
    return new Schema(this.codec, "optional", this.description);
  }

  // An optional field that the document says to give, whose absence the command itself refuses.
  get expected(): Schema<T, "optional"> {
    return new Schema(this.codec, "optional", this.description, true);
  }
}

type AnySchema = Schema<any, Mode>; // oxlint-disable-line typescript/no-explicit-any
export type Fields = { readonly [name: string]: AnySchema };

// The type of the values that a schema describes.
export type Infer<S> = S extends Schema<infer T, Mode> ? T : never;

type OptionalNames<F extends Fields> = { [K in keyof F]: F[K] extends Schema<any, "optional"> ? K : never }[keyof F]; // oxlint-disable-line typescript/no-explicit-any
type ObjectOf<F extends Fields> = { [K in Exclude<keyof F, OptionalNames<F>>]: Infer<F[K]> } & { [K in OptionalNames<F>]?: Infer<F[K]> | undefined };
type Flat<T> = { [K in keyof T]: T[K] };

const simple = <T>(codec: Codec<T>) => new Schema<T>(codec, "required");
const wrong = (what: string): Error => new Error(`it is not ${what}`);

function whole(value: Value, what: string): bigint {
  if (value.type !== "number" || !/^-?[0-9]{1,19}$/.test(value.text)) throw wrong(what);
  const n = BigInt(value.text);
  if (BigInt.asIntN(64, n) !== n) throw wrong(what);
  return n;
}

function safe(value: Value): number {
  const n = Number(whole(value, "a whole number"));
  if (!Number.isSafeInteger(n)) throw wrong("a whole number that kman can hold exactly");
  return n;
}

export const string = simple<string>({
  kind: "string",
  zero: () => "",
  decode: (value) => {
    if (value.type !== "string") throw wrong("a string");
    return value.text;
  },
  encode: (text) => quoteJSON(text),
  describe: () => ({ type: "string" }),
});

export const boolean = simple<boolean>({
  kind: "boolean",
  zero: () => false,
  decode: (value) => {
    if (value.type !== "boolean") throw wrong("true or false");
    return value.value;
  },
  encode: String,
  describe: () => ({ type: "boolean" }),
});

export const int = simple<number>({ kind: "integer", zero: () => 0, decode: safe, encode: String, describe: () => ({ type: "integer" }) });

// Go's int64, for what stays far below 2^53, such as an id.
export const int64 = simple<number>({ kind: "integer", zero: () => 0, decode: safe, encode: String, describe: () => ({ type: "integer", format: "int64" }) });

// The same for amounts of money and counts of tokens, which no arithmetic may round.
export const amount = simple<bigint>({
  kind: "integer",
  zero: () => 0n,
  decode: (value) => whole(value, "a whole number"),
  encode: String,
  describe: () => ({ type: "integer", format: "int64" }),
});

// A time in milliseconds, in RFC 3339 form on the wire. A time that may be missing is optional, never 0.
export const time = simple<number>({
  kind: "time",
  zero: () => 0,
  decode: (value) => {
    const ms = value.type === "string" ? parseTime(value.text) : undefined;
    if (ms === undefined) throw wrong("a time in RFC 3339 form, such as 2026-11-24T09:30:00Z");
    return ms;
  },
  encode: (ms) => `"${timeText(ms)}"`,
  describe: () => ({ type: "string", format: "date-time" }),
});

// Any JSON, held as its text. Empty is none, which is only for a field that may be left out.
export const json = simple<string>({ kind: "JSON", zero: () => "", decode: valueText, encode: (text) => text || "null", describe: () => ({ description: "Any JSON value." }) });

// A secret on its way in. It prints as a placeholder, so that a request that reaches a log line leaks nothing.
export class Secret {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  reveal(): string {
    return this.#text;
  }

  toString(): string {
    return "[secret]";
  }

  toJSON(): string {
    return "[secret]";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[secret]";
  }
}

export const secret = simple<Secret>({
  kind: "secret",
  zero: () => new Secret(""),
  decode: (value) => new Secret(string.codec.decode(value)),
  encode: () => {
    throw new Error("admin: a secret given to kman is never written out");
  },
  describe: () => ({ type: "string" }),
});

// A string that is one of a few. A request is not checked for it: only answers hold one.
export const oneOf = <T extends string>(...values: [T, ...T[]]): Schema<T> =>
  simple<T>({ kind: "string", zero: () => values[0], decode: (value) => string.codec.decode(value) as T, encode: quoteJSON, describe: () => ({ type: "string", enum: values }) });

export const array = <T>(items: Schema<T>): Schema<T[]> =>
  simple({
    kind: "list",
    zero: () => [],
    decode: (value) => {
      if (value.type !== "array") throw wrong("a list");
      return value.items.map((item) => read(items, item));
    },
    encode: (list) => `[${list.map((item) => items.codec.encode(item)).join(",")}]`,
    describe: (components) => ({ type: "array", items: items.codec.describe(components) }),
  });

export class ObjectSchema<F extends Fields> extends Schema<Flat<ObjectOf<F>>> {
  readonly name: string;
  readonly fields: F;

  constructor(name: string, fields: F) {
    const entries = Object.entries(fields);
    const zero = (): Record<string, unknown> => Object.fromEntries(entries.filter(([, field]) => field.mode !== "optional").map(([key, field]) => [key, field.codec.zero()]));
    const codec: Codec<Record<string, unknown>> = {
      kind: "object",
      zero,
      decode: (value) => {
        if (value.type !== "object") throw wrong("an object");
        const out = zero();
        for (const [written, member] of value.members) {
          const key = foldName(written);
          const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
          if (!field) throw new Error(`json: unknown field ${quote(written)}`);
          try {
            if (member.type !== "null" || field.codec.kind === "JSON") out[key] = field.codec.decode(member);
            else if (field.mode === "optional") delete out[key]; // as if it was not given
          } catch (err) {
            throw new Error(`${key}: ${(err as Error).message}`, { cause: err });
          }
        }
        return out;
      },
      encode: (object) => {
        const members: string[] = [];
        for (const [key, { codec, mode }] of entries) {
          const value = object[key];
          if (mode === "optional" ? value === undefined : mode === "omitempty" && isEmpty(value)) continue;
          members.push(`"${key}":${codec.encode(value)}`);
        }
        return `{${members.join(",")}}`;
      },
      describe: (components) => {
        if (!Object.hasOwn(components, name)) {
          components[name] = undefined; // its place, in case the type refers to itself
          components[name] = {
            type: "object",
            properties: Object.fromEntries(entries.map(([key, field]) => [key, describe(field, components)])),
            required: entries.filter(([, field]) => field.mustGive).map(([key]) => key),
            additionalProperties: false,
          };
        }
        return { $ref: `#/components/schemas/${name}` };
      },
    };
    super(codec as Codec<Flat<ObjectOf<F>>>, "required");
    [this.name, this.fields] = [name, fields];
  }
}

// An object with these fields and no other. Its name is the one it has in the OpenAPI document.
export const object = <F extends Fields>(name: string, fields: F): ObjectSchema<F> => new ObjectSchema(name, fields);

// Reads a value as a request's or a stored one, null leaving the zero value.
export const read = <T>(schema: Schema<T, Mode>, value: Value): T => (value.type === "null" ? schema.codec.zero() : schema.codec.decode(value));

export const encode = <T>(schema: Schema<T, Mode>, value: T): string => schema.codec.encode(value);

// The JSON Schema of a field, with the types it needs put in components.
export function describe(field: Schema<unknown, Mode>, components: JSONSchema): JSONSchema {
  const { description, codec } = field;
  const schema = codec.describe(components);
  if (description === "") return schema;
  return "$ref" in schema ? { description, allOf: [schema] } : { ...schema, description };
}

const isEmpty = (value: unknown) => value === "" || value === 0 || value === 0n || value === false || (Array.isArray(value) && value.length === 0);

// A string in JSON as Go writes it, safe to put in a page.
export const quoteJSON = (text: string): string => JSON.stringify(text).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function valueText(value: Value): string {
  switch (value.type) {
    case "object":
      return `{${value.members.map(([name, member]) => `${quoteJSON(name)}:${valueText(member)}`).join(",")}}`;
    case "array":
      return `[${value.items.map(valueText).join(",")}]`;
    case "string":
      return quoteJSON(value.text);
    case "number":
      return value.text;
    case "boolean":
      return String(value.value);
    case "null":
      return "null";
  }
}

const rfc3339 = /^\d{4}-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:Z|[+-](\d\d):(\d\d))$/;

// The milliseconds of a time in RFC 3339 form, or undefined when it is none.
export function parseTime(text: string): number | undefined {
  const found = rfc3339.exec(text);
  if (!found) return undefined;
  const [month, day, hour, minute, second, offsetHour = 0, offsetMinute = 0] = found.slice(1).map((part) => Number(part ?? 0));
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return undefined;
  const lastDay = new Date(Date.UTC(2000, month, 0));
  lastDay.setUTCFullYear(Number(text.slice(0, 4)), month, 0);
  return day > lastDay.getUTCDate() ? undefined : Date.parse(text.replace(/(\.\d{3})\d+/, "$1"));
}

// The time in RFC 3339 form, as short as it can be said. 0 is none, which Go writes as its first instant.
export const timeText = (ms: number): string => (ms === 0 ? "0001-01-01T00:00:00Z" : new Date(ms).toISOString().replace(/\.?0*Z$/, "Z"));
