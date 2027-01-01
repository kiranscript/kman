// What the release checks read: the repository's files, its workflows, and its scripts run on made-up input. The checks
// hold the committed release configuration to SPEC §15, so a change that weakens the release fails CI before a tag.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { parse } from "yaml";

export const root = path.join(import.meta.dirname, "../../..");

// The repository's owner and name. scripts/set-repo.sh rewrites them here with everywhere else.
export const slug = "kiranscript/kman";
export const [owner, project] = slug.split("/");

export const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8");

export type Fields = Record<string, unknown>;

export const readYAML = (file: string): unknown => parse(read(file));

export type Step = { name: string; if: string; uses: string; run: string; with: Record<string, string>; env: Record<string, string> };

export type Job = {
  runsOn: unknown;
  needs: string[];
  if: string;
  permissions: unknown; // undefined when the job sets none
  strategy: unknown;
  env: Fields;
  steps: Step[];
};

export type Workflow = { on: Fields; permissions: unknown; jobs: Record<string, Job> };

const words = (value: unknown): Record<string, string> => Object.fromEntries(Object.entries((value ?? {}) as Fields).map(([name, text]) => [name, String(text)]));

export function readWorkflow(name: string): Workflow {
  const file = readYAML(`.github/workflows/${name}`) as { on: Fields; permissions?: unknown; jobs: Record<string, Fields> };
  const jobs = Object.entries(file.jobs).map(([id, job]): [string, Job] => {
    const steps = ((job.steps ?? []) as Fields[]).map((step): Step => {
      const { name = "", if: when = "", uses = "", run = "" } = words({ name: step.name ?? "", if: step.if ?? "", uses: step.uses ?? "", run: step.run ?? "" });
      return { name, if: when, uses, run, with: words(step.with), env: words(step.env) };
    });
    const needs = job.needs === undefined ? [] : [job.needs].flat().map(String);
    return [id, { runsOn: job["runs-on"], needs, if: (job.if ?? "") as string, permissions: job.permissions, strategy: job.strategy, env: (job.env ?? {}) as Fields, steps }];
  });
  return { on: file.on, permissions: file.permissions, jobs: Object.fromEntries(jobs) };
}

export function readJob(workflow: string, id: string): Job {
  const job = readWorkflow(workflow).jobs[id];
  assert.ok(job, `${workflow} has no ${id} job`);
  return job;
}

export function workflowNames(): string[] {
  const names = fs.readdirSync(path.join(root, ".github/workflows")).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(names.length > 0, "no workflows found");
  return names;
}

// The action a step uses, whatever the ref: owner/repo or owner/repo/folder.
export const actionOf = (step: Step): string => step.uses.split("@")[0];

export const stepsUsing = (job: Job, action: string): Step[] => job.steps.filter((step) => actionOf(step) === action);

// Everything a job runs, as one text.
export const scriptOf = (job: Job): string => job.steps.map((step) => `${step.run}\n`).join("");

export function assertIncludes(text: string, wanted: string[], where: string): void {
  assert.deepEqual(wanted.filter((want) => !text.includes(want)), [], `${where} lacks these`);
}

export function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "releasecheck-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  return dir;
}

export type Ran = { ok: boolean; stdout: string; all: string };

// Runs scripts/<name> in dir.
export function runScript(dir: string, name: string, args: string[], env: NodeJS.ProcessEnv = {}): Ran {
  const { status, stdout, stderr, error } = spawnSync("sh", [path.join(root, "scripts", name), ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
  if (error) throw error;
  return { ok: status === 0, stdout, all: stdout + stderr };
}

// The files git tracks, or undefined outside a checkout.
export function trackedFiles(): string[] | undefined {
  const { status, stdout } = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 << 20 });
  return status === 0 ? stdout.split("\0").filter((file) => file !== "") : undefined;
}

// The six release targets, as the archives name them.
export const targets = ["darwin_amd64", "darwin_arm64", "linux_amd64", "linux_arm64", "windows_amd64", "windows_arm64"];

// A checksums.txt for version with one made-up digest per release file, and those digests by target.
export function checksumsFor(version: string): { text: string; sums: Record<string, string> } {
  const sums: Record<string, string> = {};
  let text = "";
  for (const [i, target] of [...targets, "source"].entries()) {
    const name = target === "source" ? `kman_${version}.tar.gz` : `kman_${version}_${target}.${target.startsWith("windows_") ? "zip" : "tar.gz"}`;
    sums[target] = (i + 1).toString(16).repeat(64);
    text += `${sums[target]}  ${name}\n${"f".repeat(64)}  ${name}.spdx.json\n`;
  }
  return { text: `${text}${"e".repeat(64)}  kman_${version}_amd64.deb\n`, sums };
}

// The checksums without the files whose name ends with this.
export const without = (checksums: string, ending: string): string => checksums.split("\n").filter((line) => !line.endsWith(ending)).join("\n");

// A job that publishes runs for stable releases only.
export const stableOnly = "${{ !contains(github.ref_name, '-') }}";
