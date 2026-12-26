// JSON as Go's json.MarshalIndent prints a map: keys in order, and the characters HTML minds escaped.
export function indentedJSON(fields: Record<string, string | boolean>): string {
  const sorted = Object.fromEntries(Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify(sorted, null, 2).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
