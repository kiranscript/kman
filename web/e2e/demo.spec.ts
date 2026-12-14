import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { attachSecurityGuards } from "./fixtures.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const defaultBin = path.resolve(repoRoot, "web/.vite/kman-e2e");

function cleanDemoEnv(tmpRoot: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.toUpperCase().startsWith("KMAN_")) {
      out[k] = v;
    }
  }
  out.HOME = path.join(tmpRoot, "home");
  out.XDG_CONFIG_HOME = path.join(tmpRoot, "config");
  out.XDG_DATA_HOME = path.join(tmpRoot, "data");
  out.TMPDIR = path.join(tmpRoot, "tmp");
  for (const dir of [out.HOME, out.XDG_CONFIG_HOME, out.XDG_DATA_HOME, out.TMPDIR]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return out;
}

test("kman demo opens React dashboard directly with DEMO banner and resolves decoy incident", async ({
  page,
}) => {
  const binPath = process.env.KMAN_BIN || defaultBin;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-pw-demo-"));
  const env = cleanDemoEnv(rootDir);

  const proc = spawn(binPath, ["demo", "--no-open"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let demoDir = "";
  let demoURL = "";
  let exitCode: number | null = null;
  const exited = new Promise<number | null>((resolve) => {
    proc.on("exit", (code) => {
      exitCode = code;
      resolve(code);
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for kman demo URL.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 60_000);
      const check = () => {
        const dirMatch = stdout.match(/a throwaway install in (\S+),/);
        if (dirMatch) {
          demoDir = dirMatch[1]!;
        }
        const urlMatch = stdout.match(/(http:\/\/kman\.localhost:\d+\/ui\/)/);
        if (urlMatch && demoDir) {
          demoURL = urlMatch[1]!;
          clearTimeout(timer);
          resolve();
        }
      };
      proc.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        check();
      });
      proc.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`kman demo exited early (${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      });
    });

    const origin = new URL(demoURL).origin;
    const guard = await attachSecurityGuards(page, origin);

    await page.goto(demoURL);
    await expect(page.getByTestId("demo-banner")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("demo-banner")).toContainText("DEMO MODE");

    const openIncidents = page.getByTestId("overview-open-incidents");
    await expect(openIncidents).toBeVisible();
    await expect(openIncidents).toContainText("decoy-env");

    await openIncidents.getByRole("link", { name: /decoy-env/i }).click();
    await expect(page.getByTestId("incident-action-acknowledge")).toBeVisible();

    await page.getByTestId("incident-action-acknowledge").click();
    await page.getByTestId("confirm-acknowledge-dialog").getByRole("button", { name: /confirm|acknowledge/i }).click();
    await expect(page.getByTestId("confirm-acknowledge-dialog")).toBeHidden();

    await page.getByTestId("incident-action-resolve").click();
    await page.getByTestId("confirm-resolve-dialog").getByRole("button", { name: /confirm|resolve/i }).click();
    await expect(page.getByTestId("confirm-resolve-dialog")).toBeHidden();
    await expect(page.getByTestId("incident-state-badge")).toContainText(/resolved/i);

    await page.getByRole("button", { name: /sign out/i }).click();
    await expect(page.getByTestId("demo-banner")).toBeVisible();
    await expect(page.getByTestId("demo-continue")).toBeVisible();
    await page.getByTestId("demo-continue").click();
    await expect(page.getByTestId("overview-open-incidents")).toBeVisible();

    await guard.assertClean();

    proc.kill("SIGINT");
    await Promise.race([
      exited,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("kman demo did not exit on SIGINT")), 20_000)),
    ]);
    expect(exitCode).toBe(0);
    expect(fs.existsSync(demoDir)).toBe(false);
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
      await exited.catch(() => {});
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
