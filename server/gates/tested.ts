import fs from "node:fs";
import ts from "typescript";
import { isTest, root, sourceFiles, walk, type SourceFile } from "./files.ts";

// Returns every module under src that has no test. A file named like a test that runs none doesn't count.
export function checkTested(src: string): string[] {
  const files = sourceFiles(src);
  return fs
    .readdirSync(src, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !root.includes(entry.name))
    .map((entry) => entry.name)
    .sort()
    .filter((module) => !files.some((file) => file.module === module && isTest(file) && hasTest(file)))
    .map((module) => `${module}: has no tests`);
}

function hasTest(file: SourceFile): boolean {
  let found = false;
  walk(file, (node) => (found ||= ts.isCallExpression(node) && node.expression.getText() === "test"));
  return found;
}
