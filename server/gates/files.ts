import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

// What wires the modules together. The rest of src is modules, a folder each.
export const root = ["main.ts", "cmd", "run"];

export type SourceFile = { name: string; module: string; path: string }; // name is relative to src, with slashes

// Every file under src that is code, by name.
export function sourceFiles(src: string): SourceFile[] {
  return fs
    .readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name))
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const parts = path.relative(src, file).split(path.sep);
      return { name: parts.join("/"), module: parts[0], path: file };
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

export const isTest = (file: SourceFile) => file.name.endsWith(".test.ts");

// Calls visit with every node of a file and the line it is on.
export function walk(file: SourceFile, visit: (node: ts.Node, line: number) => void): void {
  const source = ts.createSourceFile(file.path, fs.readFileSync(file.path, "utf8"), ts.ScriptTarget.Latest, true);
  const each = (node: ts.Node) => {
    visit(node, source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    ts.forEachChild(node, each);
  };
  each(source);
}
