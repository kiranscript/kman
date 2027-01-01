// Reads YAML into a known shape the way Go's yaml.v3 does with KnownFields: the same documents, the same values and
// the same messages. The yaml package does the parsing, and everything a scalar can mean is decided here.
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, type Document, type ParsedNode, type YAMLMap } from "yaml";
import { quote } from "../token/text.ts";

type Kind = "string" | "bool" | "strings";
export type Shape = { type: string; fields: { [name: string]: Kind | Shape }; decode?: (node: ParsedNode, decoder: Decoder) => unknown };

type Value<S> = S extends "string" ? string : S extends "bool" ? boolean : S extends "strings" ? string[] : S extends { fields: infer F } ? { -readonly [N in keyof F]: Value<F[N]> } : never;

const goNames: Record<Kind, string> = { string: "string", bool: "bool", strings: "[]string" };

// Every character YAML has no place for.
const notYAML = /[^\t\n\r\x20-\x7e\x85\xa0-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;

// The value of text's first document. What it leaves out is empty or false. Throws with every field that doesn't fit.
export function parseYAML<S extends Shape>(text: string, shape: S): Value<S> {
  if (notYAML.test(text)) throw new Error("yaml: control characters are not allowed");
  const lines = new LineCounter();
  // "failsafe" leaves each scalar as it is written.
  const documents = parseAllDocuments<ParsedNode>(text, { schema: "failsafe", lineCounter: lines, uniqueKeys: false, logLevel: "silent" });
  const document = Array.isArray(documents) ? (documents[0] as Document.Parsed | undefined) : undefined;
  const [syntax] = document?.errors ?? (documents as { errors?: Document["errors"] }).errors ?? [];
  if (syntax) throw new Error(`yaml: line ${lines.linePos(syntax.pos[0]).line}: ${syntax.message.split(" at line ")[0]}`);
  const decoder = new Decoder(document, lines);
  const value = decoder.struct(document?.contents ?? undefined, shape);
  if (decoder.errors.length > 0) throw new Error(`yaml: unmarshal errors:\n  ${decoder.errors.join("\n  ")}`);
  return value as Value<S>;
}

export class Decoder {
  readonly errors: string[] = [];
  readonly #document: Document.Parsed | undefined;
  readonly #lines: LineCounter;

  constructor(document: Document.Parsed | undefined, lines: LineCounter) {
    this.#document = document;
    this.#lines = lines;
  }

  struct(node: ParsedNode | undefined, shape: Shape): Record<string, unknown> {
    const out = Object.fromEntries(Object.entries(shape.fields).map(([name, kind]) => [name, zero(kind)]));
    this.#fill(this.resolve(node), shape, out, new Set());
    return out;
  }

  // The node an alias stands for.
  resolve(node: ParsedNode | undefined): ParsedNode | undefined {
    if (!isAlias(node)) return node;
    const found = node.resolve(this.#document!) as ParsedNode | undefined;
    if (!found) throw new Error(`yaml: unknown anchor '${node.source}' referenced`);
    return found;
  }

  #fill(node: ParsedNode | undefined, shape: Shape, out: Record<string, unknown>, done: Set<string>): void {
    if (!node || tagOf(node) === "!!null") return;
    if (!isMap(node)) return this.#mismatch(node, shape.type);
    if (this.#repeats(node)) return;
    let merge: ParsedNode | undefined;
    for (const { key, value } of node.items) {
      const name = this.resolve(key);
      if (isScalar(name) && tagOf(name) === "!!merge") {
        merge = value ?? undefined;
        continue;
      }
      if (!isScalar(name)) {
        this.#mismatch(name!, "string");
        continue;
      }
      if (tagOf(name) === "!!null") continue;
      const field = name.value as string;
      if (!Object.hasOwn(shape.fields, field)) {
        this.errors.push(`line ${this.#line(key)}: field ${field} not found in type ${shape.type}`);
        continue;
      }
      if (done.has(field)) continue; // a merged mapping gives only what the others left out
      done.add(field);
      const kind = shape.fields[field];
      const given = this.resolve(value ?? undefined);
      if (typeof kind !== "string") out[field] = given && kind.decode && tagOf(given) !== "!!null" ? kind.decode(given, this) : this.struct(given, kind);
      else out[field] = this.#value(given, kind);
    }
    const from = this.resolve(merge);
    for (const mapping of isSeq(from) ? from.items.map((n) => this.resolve(n)) : merge ? [from] : []) {
      if (!isMap(mapping)) throw new Error("yaml: map merge requires map or sequence of maps as the value");
      this.#fill(mapping, shape, out, done);
    }
  }

  #value(node: ParsedNode | undefined, kind: Kind): unknown {
    if (!node || tagOf(node) === "!!null") return zero(kind);
    if (kind === "strings" && isSeq(node)) {
      return node.items.flatMap((item) => {
        const element = this.resolve(item);
        const before = this.errors.length;
        const value = element && tagOf(element) !== "!!null" ? [this.#value(element, "string")] : [];
        return this.errors.length > before ? [] : value;
      });
    }
    if (isScalar(node)) {
      const { value } = node as { value: string | Uint8Array }; // bytes for a !!binary
      if (kind === "string") return typeof value === "string" ? value : Buffer.from(value).toString();
      const word = kind === "bool" ? truth(node) : undefined;
      if (word !== undefined) return word;
    }
    this.#mismatch(node, goNames[kind]);
    return zero(kind);
  }

  #repeats(map: YAMLMap.Parsed): boolean {
    const before = this.errors.length;
    for (const [i, { key: first }] of map.items.entries()) {
      for (const { key: again } of map.items.slice(i + 1)) {
        if (isScalar(first) && isScalar(again) && first.value === again.value) {
          this.errors.push(`line ${this.#line(again)}: mapping key ${quote(again.value as string)} already defined at line ${this.#line(first)}`);
        }
      }
    }
    return this.errors.length > before;
  }

  #mismatch(node: ParsedNode, type: string): void {
    const text = isScalar(node) ? String(node.value) : "";
    const shown = !isScalar(node) ? "" : text.length > 10 ? ` \`${text.slice(0, 7)}...\`` : ` \`${text}\``;
    this.errors.push(`line ${this.#line(node)}: cannot unmarshal ${tagOf(node)}${shown} into ${type}`);
  }

  #line = (node: ParsedNode) => this.#lines.linePos(node.range[0]).line;
}

const zero = (kind: Kind | Shape): unknown => {
  if (kind === "string") return "";
  if (kind === "bool") return false;
  if (kind === "strings") return [];
  return Object.fromEntries(Object.entries(kind.fields).map(([name, inner]) => [name, zero(inner)]));
};

// A bool field also takes the words of YAML 1.1, quoted or not.
function truth(node: ParsedNode & { value: unknown }): boolean | undefined {
  const [tag, word] = [tagOf(node), String(node.value)];
  if (tag === "!!bool") return /^t/i.test(word);
  if (tag !== "!!str") return undefined;
  if (/^(y|Y|yes|Yes|YES|on|On|ON)$/.test(word)) return true;
  return /^(n|N|no|No|NO|off|Off|OFF)$/.test(word) ? false : undefined;
}

// What a node is, as yaml.v3 names it.
export function tagOf(node: ParsedNode): string {
  if (isMap(node)) return "!!map";
  if (isSeq(node)) return "!!seq";
  if (!isScalar(node)) return "";
  const tag = node.tag && node.tag !== "!" ? node.tag.replace("tag:yaml.org,2002:", "!!") : undefined;
  if (tag === undefined) return node.type === "PLAIN" ? meaning(node.value as string) : "!!str";
  const text = String(node.value);
  if (["!!null", "!!bool", "!!int", "!!float"].includes(tag) && meaning(text) !== tag && !(tag === "!!float" && meaning(text) === "!!int")) {
    throw new Error(`yaml: cannot decode ${meaning(text)} \`${text}\` as a ${tag}`);
  }
  return tag;
}

// What plain text stands for.
function meaning(text: string): string {
  if (/^(|~|null|Null|NULL)$/.test(text)) return "!!null";
  if (/^(true|True|TRUE|false|False|FALSE)$/.test(text)) return "!!bool";
  if (text === "<<") return "!!merge";
  if (/^[-+]?(0b[01_]+|0o?[0-7_]+|0x[0-9a-fA-F_]+|0|[1-9][0-9_]*)$/.test(text)) return "!!int";
  if (/^[-+]?(\.[0-9]+|[0-9][0-9_]*(\.[0-9_]*)?)([eE][-+]?[0-9]+)?$/.test(text) || /^([-+]?\.(inf|Inf|INF)|\.(nan|NaN|NAN))$/.test(text)) return "!!float";
  if (/^\d{4}-\d\d?-\d\d?([Tt ]\s*\d\d?:\d\d:\d\d(\.\d+)?\s*(Z|[-+]\d\d?(:\d\d)?)?)?$/.test(text)) return "!!timestamp";
  return "!!str";
}
