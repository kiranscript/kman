// Checks that a generated reference page is current, or writes it.
//
//   node tools/ts/reference/main.ts admin-api [--write]
//   node tools/ts/reference/main.ts cli --kman <the kman executable> [--write]
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { adminAPIReference, type OpenAPI } from "./admin-api.ts";
import { cliReference, commandsOf } from "./cli.ts";

const docs = path.join(import.meta.dirname, "../../../docs");

// A page, and what it should say. kman is the executable the CLI page describes.
export function page(name: string, kman?: string): { file: string; text: string } {
  if (name === "admin-api") {
    const doc = JSON.parse(fs.readFileSync(path.join(docs, "admin-api/openapi.json"), "utf8")) as OpenAPI;
    return { file: path.join(docs, "admin-api/README.md"), text: adminAPIReference(doc) };
  }
  if (name === "cli" && kman) return { file: path.join(docs, "cli.md"), text: cliReference(commandsOf(path.resolve(kman))) };
  throw new Error("usage: reference admin-api [--write] | cli --kman <executable> [--write]");
}

export function isCurrent({ file, text }: { file: string; text: string }): boolean {
  return fs.existsSync(file) && fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text; // a Windows checkout may have CRLF
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { write: { type: "boolean" }, kman: { type: "string" } } });
    const made = page(positionals[0], values.kman);
    if (values.write) fs.writeFileSync(made.file, made.text);
    else if (!isCurrent(made)) throw new Error(`${path.relative(process.cwd(), made.file)} is stale: run this again with --write`);
  } catch (err) {
    console.error("reference:", (err as Error).message);
    process.exitCode = 1;
  }
}
