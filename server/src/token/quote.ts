// A string in double quotes, as Go's %q prints it: what a terminal would not show is escaped. Pure ES2022 with no Node
// imports so code shared with the dashboard can import it.
const escapes: Record<string, string> = { "\x07": "\\a", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\v": "\\v", '"': '\\"', "\\": "\\\\" };

export function quote(s: string): string {
  const inner = s.replace(/["\\]|(?! )[\p{C}\p{Z}]/gu, (c) => {
    const code = c.codePointAt(0)!;
    if (c in escapes) return escapes[c];
    if (code < 0x80) return `\\x${code.toString(16).padStart(2, "0")}`;
    return code > 0xffff ? `\\U${code.toString(16).padStart(8, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
  });
  return `"${inner}"`;
}
