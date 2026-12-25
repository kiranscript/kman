// The import rule of ADR 0006, checked against TypeScript's imports.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

// The modules over admin that nothing may import.
const transports = ["adminapi", "dashboard"];

// The composition root wires the modules together, so it may import any of them and none may import it.
const root = ["main.ts", "cmd", "run"];

// The closed import list of the modules ADR 0006 constrains, besides token, which every module may import.
const allowed: Record<string, string[] | undefined> = {
  adminapi: ["admin"],
  dashboard: ["admin"],
  admin: ["store", "registry", "vault", "events"],
  gateway: ["registry", "policy", "limiter", "meter", "vault", "profiles", "events"],
  alerts: ["store", "events"],
};

const modules = [...transports, "admin", "alerts", "detect", "events", "gateway", "limiter", "meter", "policy", "pricing", "profiles", "registry", "store", "token", "vault"];

// Checks every module under src and returns what breaks the rule. A type counts as an import, as in Go. Only
// production code counts: a test may reach further.
export function checkImports(src: string): string[] {
  const violations: string[] = [];
  for (const entry of fs.readdirSync(src, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const from = owner(src, file);
    if (!entry.isFile() || root.includes(from) || !/\.[cm]?[jt]sx?$/.test(file) || file.endsWith(".test.ts")) continue;
    const report = (problem: string) => violations.push(`${path.relative(src, file).replaceAll(path.sep, "/")}: ${problem}`);
    if (!modules.includes(from)) report("is in no module of ADR 0006");
    if (!file.endsWith(".ts")) report("is not TypeScript, so nothing checks it");
    for (const { fileName } of ts.preProcessFile(fs.readFileSync(file, "utf8"), true, true).importedFiles) {
      if (!fileName.startsWith(".")) continue;
      const to = owner(src, path.resolve(path.dirname(file), fileName));
      const why = to === ".." || to === from ? undefined : problem(from, to);
      if (why) report(`imports ${to} (${why})`);
    }
  }
  return violations.sort();
}

// The first part of a file's path under src: its module, such as "gateway" for gateway/sse/reader.ts.
function owner(src: string, file: string): string {
  return path.relative(src, file).split(path.sep)[0];
}

function problem(from: string, to: string): string | undefined {
  if (root.includes(to)) return "no module may import the composition root";
  if (from === "token") return "token is a leaf and imports no other module";
  if (transports.includes(to)) return "nothing may import a transport";
  const list = allowed[from];
  if (to === "token" || !list || list.includes(to)) return undefined;
  if (transports.includes(from)) return "a transport may import only admin and token";
  return `${from} may import only ${list.join(", ")} and token`;
}
