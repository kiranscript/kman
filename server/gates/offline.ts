// Some modules may not reach the network: what they know comes with the release, or from a file the operator names.
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import { isTest, sourceFiles, walk } from "./files.ts";

// Node's modules through which code could reach the network, itself or by running something that does.
const networked = ["child_process", "cluster", "dgram", "dns", "http", "http2", "https", "inspector", "net", "quic", "tls", "wasi", "worker_threads"];

// What they hold that reaches nothing, for whoever takes it by its name and nothing else.
const harmless = ["isIP", "isIPv4", "isIPv6"];

// What needs no import, and what gets at a module without naming it in one.
const globals = ["fetch", "WebSocket", "WebSocketStream", "EventSource", "XMLHttpRequest", "require", "createRequire", "getBuiltinModule", "eval", "Function"];

export const priceData = "price data is never fetched at runtime (ADR 0007)";
export const geoipData = "GeoIP databases are read from files, and downloaded only outside policy (ADR 0008)";

// Returns whatever could reach the network in a module of src, and in all that it imports, with why it may not. A package
// counts, as nothing here looks inside one.
export function checkOffline(src: string, module: string, why: string): string[] {
  const all = new Map(sourceFiles(src).map((file) => [file.path, file]));
  const waiting = [...all.values()].filter((file) => file.module === module && !isTest(file));
  const seen = new Set(waiting);
  const violations: string[] = [];
  for (const file of waiting) {
    walk(file, (node, line) => {
      const report = (what: string) => violations.push(`${module}: ${file.name}:${line} ${what}; ${why}`);
      if (ts.isIdentifier(node) && globals.includes(node.text) && !ts.isPropertyAssignment(node.parent)) report(`uses ${node.text}`);
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && !ts.isStringLiteral(node.arguments[0])) report("imports what only running it tells");
      if (!ts.isStringLiteral(node) || !isImported(node)) return;
      const name = node.text;
      if (name.startsWith(".")) {
        const target = path.resolve(path.dirname(file.path), name);
        const next = all.get(target);
        if (next && !seen.has(next)) {
          seen.add(next);
          waiting.push(next);
        } else if (!next && !name.endsWith(".json")) report(`imports ${name}, which is not in src`);
      } else if (!isBuiltin(name) || (networked.includes(name.replace(/^node:/, "").split("/")[0]) && !takesHarmless(node.parent))) report(`depends on ${name}`);
    });
  }
  return violations;
}

// Whether a text is what an import or an export takes from. An import of types only is gone when the code runs.
function isImported({ parent }: ts.StringLiteral): boolean {
  if (ts.isImportDeclaration(parent)) return !parent.importClause?.isTypeOnly;
  if (ts.isExportDeclaration(parent)) return !parent.isTypeOnly;
  return ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword;
}

function takesHarmless(node: ts.Node): boolean {
  const names = ts.isImportDeclaration(node) ? (node.importClause?.name ? undefined : node.importClause?.namedBindings) : ts.isExportDeclaration(node) ? node.exportClause : undefined;
  if (!names || !(ts.isNamedImports(names) || ts.isNamedExports(names))) return false;
  return names.elements.every(({ isTypeOnly, propertyName, name }) => isTypeOnly || harmless.includes((propertyName ?? name).text));
}
