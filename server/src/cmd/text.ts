// Text as Go writes it, where the wording is part of what kman promises.

const escapes: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\v": "\\v", '"': '\\"', "\\": "\\\\" };

// A string in double quotes, as Go's %q prints it: what a terminal would not show is escaped.
export function quote(s: string): string {
  const inner = s.replace(/["\\]|(?! )[\p{C}\p{Z}]/gu, (c) => {
    const code = c.codePointAt(0)!;
    if (c in escapes) return escapes[c];
    if (code < 0x80) return `\\x${code.toString(16).padStart(2, "0")}`;
    return code > 0xffff ? `\\U${code.toString(16).padStart(8, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
  return `"${inner}"`;
}

// JSON as Go's json.MarshalIndent prints a map: keys in order, and the characters HTML minds escaped.
export function indentedJSON(fields: Record<string, string | boolean>): string {
  const sorted = Object.fromEntries(Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify(sorted, null, 2).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
