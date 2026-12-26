import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { run } from "./main.ts";

const now = new Date("2026-11-06T00:00:00Z");
const later = new Date("2026-11-13T00:00:00Z");

function folder(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pricegen-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}

function call(args: string[], at = now): { code: number; stdout: string; stderr: string } {
  let [stdout, stderr] = ["", ""];
  const code = run(args, { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) }, at);
  return { code, stdout, stderr };
}

test("generate writes the table, and leaves it alone while no price changes", (t) => {
  const dir = folder(t);
  const file = (name: string, value: unknown): string => {
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
    return path.join(dir, name);
  };
  const model = { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, max_output_tokens: 10 };
  const [out, report] = [path.join(dir, "table.json"), path.join(dir, "report.md")];
  const args = [
    "generate", "--litellm", file("litellm.json", { "gpt-x": model }), "--genai", file("genai.json", [{ id: "openai", models: [{ id: "gpt-x", prices: { input_mtok: 1, output_mtok: 2 } }] }]),
    "--modelsdev", file("dev.json", { openai: { models: { "gpt-x": { cost: { input: 3, output: 2 } } } } }), "--reviewed", file("reviewed.json", {}), "--out", out, "--report", report,
  ];
  assert.deepEqual(call(args), { code: 0, stdout: "", stderr: "" });
  const first = fs.readFileSync(out, "utf8");
  assert.match(first, /"generated_at": "2026-11-06T00:00:00Z"/);
  assert.match(fs.readFileSync(report, "utf8"), /`gpt-x` \|  \| input \| 1000000 \| 1000000 \| 3000000 \| 3000000 \|/);

  // A week on, the sources say the same: the date and the hashes stay.
  file("litellm.json", { "gpt-x": { ...model, note: "unrelated" } });
  assert.match(call(args, later).stderr, /no price changed/);
  assert.equal(fs.readFileSync(out, "utf8"), first);

  file("dev.json", { openai: { models: { "gpt-x": { cost: { input: 4, output: 2 } } } } });
  assert.equal(call(args, later).code, 0);
  assert.match(fs.readFileSync(out, "utf8"), /"generated_at": "2026-11-13T00:00:00Z"[^]*"input":4000000/);
});

test("the committed table passes the check", () => {
  assert.deepEqual([call(["check"]).code, call(["check"]).stderr], [0, ""]);
});

test("a wrong command line is refused", () => {
  assert.deepEqual(call([]), { code: 1, stdout: "", stderr: "pricegen: usage: pricegen generate|check [flags]\n" });
  assert.deepEqual([call(["generate"]).code, call(["check", "--bose", "x"]).code, call(["check", "--table", "nowhere.json"]).code], [1, 1, 1]);
});

test("as a program it prints a long report whole and exits with the check's code", (t) => {
  const dir = folder(t);
  const base = path.join(dir, "base.json");
  fs.writeFileSync(base, '{"schema": 1, "generated_at": "2026-11-06T00:00:00Z"}');
  const main = path.join(import.meta.dirname, "main.ts");
  const { status, stdout } = spawnSync(process.execPath, [main, "check", "--base", base], { encoding: "utf8", cwd: dir });
  assert.equal(status, 0);
  assert.equal(stdout, call(["check", "--base", base]).stdout);
  assert.ok(stdout.length > 65536);
});
