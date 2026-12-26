// The clock seam: only main.ts, cmd and run read the clock, and everything under a module takes the time as an argument.
// So a module's test never waits, and never depends on the day it runs.
import ts from "typescript";
import { isTest, root, sourceFiles, walk } from "./files.ts";

const timers = ["setTimeout", "setInterval", "setImmediate"];

// Checks every module under src and returns what breaks the rule.
export function checkClock(src: string): string[] {
  const violations: string[] = [];
  for (const file of sourceFiles(src).filter(({ module }) => !root.includes(module))) {
    const found: string[] = [];
    let mocked = false;
    walk(file, (node, line) => {
      const what = isTest(file) ? timer(node) : clock(node);
      if (what) found.push(`${file.name}:${line} uses ${what} (${isTest(file) ? "a test's timers run on node:test's mock.timers" : "only main.ts, cmd and run read the clock; take the time as an argument"})`);
      mocked ||= ts.isPropertyAccessExpression(node) && node.getText().endsWith("mock.timers");
    });
    if (!mocked) violations.push(...found);
  }
  return violations;
}

// What reads the clock in node, if it does. Date itself counts, so that no other name for it hides a read, except to
// make a date from a given time and to name the type.
function clock(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) && /^(node:)?perf_hooks$/.test(node.text) && ts.isImportDeclaration(node.parent)) return "node:perf_hooks";
  if (!ts.isIdentifier(node)) return undefined;
  const { parent, text } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    if (["hrtime", "uptime"].includes(text)) return parent.getText();
    if (!/^(globalThis|global)$/.test(parent.expression.getText())) return undefined;
  }
  if (["performance", "Temporal"].includes(text) && !ts.isPropertyAssignment(parent)) return `${text}`;
  if (text !== "Date" || ts.isTypeReferenceNode(parent)) return undefined;
  if (ts.isNewExpression(parent)) return parent.arguments?.length ? undefined : "new Date()";
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return undefined;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return ["UTC", "parse"].includes(parent.name.text) ? undefined : `Date.${parent.name.text}`;
  return "Date";
}

function timer(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) && /^(node:)?timers(\/promises)?$/.test(node.text) && ts.isImportDeclaration(node.parent)) return node.text;
  return ts.isIdentifier(node) && timers.includes(node.text) && !ts.isImportSpecifier(node.parent) ? node.text : undefined;
}
