// Pure ES2022 JSON value helpers shared with code that runs outside Node (such as the dashboard's API schemas).
export type Value =
  | { type: "object"; members: [name: string, value: Value][] }
  | { type: "array"; items: Value[] }
  | { type: "string"; text: string }
  | { type: "number"; text: string } // as it was written
  | { type: "boolean"; value: boolean }
  | { type: "null" };

// The name as Go compares a field's: letters match in either case.
export const foldName = (name: string) => name.toLowerCase().replaceAll("\u017f", "s");

// JSON as Go writes it, safe to put in a page.
export const writeJSON = (value: unknown): string => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
