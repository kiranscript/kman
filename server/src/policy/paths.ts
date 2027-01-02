// The path rules of an upstream's list and a key's. This is the one place their grammar is written.
import { quote } from "../token/text.ts";

// An ASCII control character. Those past ASCII are bytes of other characters here.
// oxlint-disable-next-line no-control-regex
export const hasControl = (text: string) => /[\x00-\x1f\x7f]/.test(text);

// Throws unless rule is "METHOD /path", with the method in capitals or * for any. In the path, a segment of * is any one
// segment, and a last segment of ** is the rest of the path, one segment or more.
export function checkPathRule(rule: string): void {
  parseRule(rule);
}

type Rule = {
  method: string; // empty for any
  segments: string[]; // as bytes, or "*"
  rest: boolean; // it ends in **, which is not in segments
};

function parseRule(rule: string): Rule {
  const space = rule.indexOf(" ");
  const [method, path] = [rule.slice(0, Math.max(space, 0)), rule.slice(space + 1)];
  if (!/^(\*|[A-Z]+)$/.test(method) || !path.startsWith("/")) throw new Error('use the form "METHOD /path", with the method in capitals or *');
  if (hasControl(path) || /[ \\?#%]/.test(path)) throw new Error("the path may not hold spaces, control characters, a backslash, a query, a fragment or a % escape");
  const segments = path.slice(1).split("/");
  for (const [i, segment] of segments.entries()) {
    const last = i === segments.length - 1;
    if (segment === "" && !last) throw new Error("the path may not hold an empty segment");
    if (segment === "." || segment === "..") throw new Error("the path may not hold . or .. segments");
    if (segment === "**" && !last) throw new Error("** must be the last segment");
    if (segment.includes("*") && segment !== "*" && segment !== "**") throw new Error("a wildcard must be a whole segment");
  }
  const rest = segments.at(-1) === "**";
  if (rest) segments.pop();
  return { method: method === "*" ? "" : method, segments: segments.map((segment) => Buffer.from(segment).toString("latin1")), rest };
}

// A list of path rules, ready to be matched. Make it once, and not for each request.
export class Paths {
  readonly #rules: Rule[];

  constructor(rules: readonly string[]) {
    this.#rules = rules.map((rule) => {
      try {
        return parseRule(rule);
      } catch (err) {
        throw new Error(`path rule ${quote(rule)}: ${(err as Error).message}`);
      }
    });
  }

  // Whether the list allows a request with this method and path. The path is as the app sent it, escapes and all, with a
  // character for each byte, as Node gives it. One that an upstream might read differently from kman matches nothing: one
  // with an empty segment (other than a last one), a . or .. segment, or a segment that decodes to hold a slash, a
  // backslash or a control character. Segments are compared decoded, so %63hat is chat.
  match(method: string, path: string): boolean {
    if (!/^[A-Z]+$/.test(method) || method === "TRACE" || method === "CONNECT") return false;
    const segments = decoded(path);
    return segments !== undefined && this.#rules.some((rule) => (rule.method === "" || rule.method === method) && matches(rule, segments));
  }
}

function matches({ segments, rest }: Rule, path: string[]): boolean {
  return (rest ? path.length > segments.length : path.length === segments.length) && segments.every((segment, i) => segment === "*" || segment === path[i]);
}

// The segments of a path with their escapes undone, or undefined for a path no rule may match.
function decoded(path: string): string[] | undefined {
  if (!path.startsWith("/") || /%(?![0-9a-f]{2})/i.test(path)) return undefined;
  const segments = path.slice(1).split("/");
  for (const [i, raw] of segments.entries()) {
    if (raw === "" && i < segments.length - 1) return undefined;
    const segment = raw.includes("%") ? raw.replace(/%(..)/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) : raw;
    if (segment === "." || segment === ".." || hasControl(segment) || /[/\\]/.test(segment)) return undefined;
    segments[i] = segment;
  }
  return segments;
}
