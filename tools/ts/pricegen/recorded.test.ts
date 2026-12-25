// The recorded results: testdata has one folder a case, with the files the generator reads and, in want, what the Go
// generator made of them (internal/pricing/pricegen/recorded_test.go records and checks them).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { run } from "./main.ts";

const testdata = path.join(import.meta.dirname, "testdata");
const now = new Date("2026-11-06T00:00:00Z");

const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

function answers(dir: string, tmp: string): Record<string, string> {
  const at = (name: string): string => path.join(dir, name);
  const [table, report] = [path.join(tmp, "table.json"), path.join(tmp, "report.md")];
  const old = fs.existsSync(at("old.json"));
  if (old) fs.writeFileSync(table, fs.readFileSync(at("old.json")));
  let ran = "";
  const call = (...args: string[]): string => {
    let [stdout, stderr] = ["", ""];
    const code = run(args, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) }, now);
    const kept = stderr.split(/(?<=\n)/).filter((line) => code === 0 || line.startsWith("::"));
    ran += `${args[0]}: exit ${code}\n${kept.join("")}`;
    return stdout;
  };
  call("generate", "--litellm", at("litellm.json"), "--genai", at("genai.json"), "--modelsdev", at("modelsdev.json"), "--reviewed", at("reviewed.json"), "--out", table, "--report", report);
  const flags = ran.includes("exit 1") ? "" : call("check", "--github", "--table", table, "--reviewed", at("reviewed.json"), ...(old ? ["--base", at("old.json")] : []));
  return { "table.json": read(table), "report.md": read(report), "flags.md": flags, "run.txt": ran };
}

for (const name of fs.readdirSync(testdata)) {
  test(`as recorded: ${name}`, (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pricegen-"));
    t.after(() => fs.rmSync(tmp, { recursive: true }));
    const dir = path.join(testdata, name);
    for (const [file, got] of Object.entries(answers(dir, tmp))) {
      assert.equal(got, read(path.join(dir, "want", file)).replaceAll("\r\n", "\n"), file);
    }
  });
}
