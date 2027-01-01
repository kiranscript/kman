// install.ps1, run by Windows PowerShell against a fake release, with folders of its
// own. It changes no PATH but the one in a file: KMAN_NO_MODIFY_PATH or KMAN_PATH_FILE
// is always set.
//
// On Windows the release holds the kman under test. Under WSL, KMAN_E2E_WINDOWS_BIN
// may name a kman.exe instead, and the machine's own PowerShell runs the script.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { kman } from "./lib/kman.ts";
import { runProgram, type Ran } from "./lib/program.ts";
import { identityPrefix, issuer, serveRelease, wantAll, windowsRelease, type Release, type Verifiers } from "./lib/release.ts";
import { repo } from "./lib/repo.ts";
import { group, windows, type T } from "./lib/suite.ts";

const exe = windows ? kman : process.env.KMAN_E2E_WINDOWS_BIN;
const powershell = windows ? "powershell.exe" : "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const script = join(repo, "install.ps1");

function needsPowerShell(t: T): string {
  if (!exe) t.skip("it needs Windows, or WSL and KMAN_E2E_WINDOWS_BIN");
  return exe;
}

/** A path as Windows programs know it. */
async function windowsPath(path: string): Promise<string> {
  if (windows) return path;
  const { stdout, stderr, code } = await runProgram("wslpath", ["-w", path], { env: process.env });
  assert.equal(code, 0, stderr);
  return stdout.trim();
}

/** WSL can time out when many Windows programs start at once: there, they run one at a time. */
let last: Promise<unknown> = Promise.resolve();
function runPowerShell(command: string, vars: Record<string, string | undefined> = {}): Promise<Ran> {
  const run = () => {
    const WSLENV = [process.env.WSLENV, ...Object.keys(vars)].filter(Boolean).join(":"); // what WSL hands on
    return runProgram(powershell, ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-Command", command], {
      env: { ...process.env, ...vars, WSLENV },
      timeout: 90_000,
    });
  };
  if (windows) return run();
  const next = last.then(run);
  last = next.catch(() => {});
  return next;
}

class Installer {
  /** Where it installs, unless a test says otherwise. */
  readonly bin: string;
  readonly localAppData: string;
  /** Stands for the user's PATH in the registry. */
  readonly pathFile: string;
  readonly #root: string;
  readonly #windowsRoot: string;
  readonly #path: string;
  readonly #profile: string;
  readonly #log: string;

  private constructor(root: string, windowsRoot: string) {
    this.#root = root;
    this.#windowsRoot = windowsRoot;
    this.bin = join(root, "bin");
    this.localAppData = join(root, "localappdata");
    this.pathFile = join(root, "user_path.txt");
    this.#path = join(root, "path");
    this.#profile = join(root, "profile");
    this.#log = join(root, "verifier.log");
  }

  static async create(t: T, { cosign, gh }: Verifiers = {}): Promise<Installer> {
    needsPowerShell(t);
    const root = await t.tempDir();
    const installer = new Installer(root, await windowsPath(root));
    for (const dir of [installer.localAppData, installer.#path, installer.#profile]) await mkdir(dir);
    const stub = (name: string, ...lines: string[]) =>
      writeFile(join(installer.#path, `${name}.cmd`), ["@echo off", `>>"%KMAN_STUB_LOG%" echo ${name} %*`, ...lines, ""].join("\r\n"));
    if (cosign !== undefined) await stub("cosign", `exit /b ${cosign}`);
    if (gh) await stub("gh", `if "%~3"=="--help" exit /b ${gh === "attestation" ? 0 : 1}`, "exit /b 0");
    return installer;
  }

  /** A path in the test's folder, as Windows programs know it. */
  windowsPath(path: string): string {
    return [this.#windowsRoot, ...relative(this.#root, path).split(sep)].join("\\");
  }

  /** Runs install.ps1, or evaluates its text as irm | iex does. A variable that is undefined is not set. */
  async run(url: string, vars: Record<string, string | undefined> = {}, evaluate = false): Promise<Ran> {
    const install = evaluate ? "Invoke-Expression ([System.IO.File]::ReadAllText($env:KMAN_TEST_SCRIPT))" : "& $env:KMAN_TEST_SCRIPT";
    const command = `$ErrorActionPreference = 'Stop'
$env:Path = "$env:KMAN_TEST_PATH;$env:SystemRoot\\System32;$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0"
try {
    ${install}
} catch {
    [Console]::Error.WriteLine($_)
    exit 1
}`;
    return runPowerShell(command, {
      KMAN_RELEASES_URL: url,
      KMAN_INSTALL_DIR: this.windowsPath(this.bin),
      KMAN_NO_MODIFY_PATH: "1",
      KMAN_ARCH: "amd64",
      LOCALAPPDATA: this.windowsPath(this.localAppData),
      USERPROFILE: this.windowsPath(this.#profile),
      KMAN_STUB_LOG: this.windowsPath(this.#log),
      KMAN_TEST_PATH: this.windowsPath(this.#path),
      KMAN_TEST_SCRIPT: await windowsPath(script),
      ...vars,
    });
  }

  /** Installs a release, which must work. */
  async install(t: T, release: Release, vars?: Record<string, string | undefined>, evaluate?: boolean): Promise<Ran> {
    const ran = await this.run(await serveRelease(t, release), vars, evaluate);
    assert.equal(ran.code, 0, ran.stderr);
    return ran;
  }

  /** Tries to install a release, which must fail and install nothing. */
  async refuse(t: T, release: Release, vars?: Record<string, string>): Promise<Ran> {
    const ran = await this.run(await serveRelease(t, release), vars);
    assert.notEqual(ran.code, 0, `install.ps1 accepted it:\n${ran.stderr}`);
    assert.ok(!existsSync(join(this.bin, "kman.exe")), "kman.exe was installed");
    return ran;
  }

  /** Checks that the kman.exe in dir is there and runs. */
  async wantInstalled(dir = this.bin): Promise<void> {
    const installed = join(dir, "kman.exe");
    assert.ok(existsSync(installed), `there is no ${installed}`);
    const { stdout, stderr } = await runPowerShell(`& '${this.windowsPath(installed).replaceAll("'", "''")}' version`);
    assert.match(stdout, /^kman /, `the installed kman does not run:\n${stderr}`);
  }

  /** What the verifiers were called with. */
  async log(): Promise<string> {
    return existsSync(this.#log) ? readFile(this.#log, "utf8") : "";
  }
}

/** The usual release, of this machine's kman.exe. */
function release(t: T, tag = "v0.1.0", arch?: string): Promise<Release> {
  return windowsRelease(tag, needsPowerShell(t), arch);
}

group("install_ps1", (test) => {
  test("cosign verifies the checksums' signature against the tag's identity", async (t) => {
    const installer = await Installer.create(t, { cosign: 0, gh: "attestation" });
    const { stderr } = await installer.install(t, await release(t));
    await installer.wantInstalled();
    const log = await installer.log();
    wantAll(log, [
      "cosign verify-blob",
      "--bundle ",
      "checksums.txt.sigstore.json",
      `--certificate-identity ${identityPrefix}v0.1.0 `,
      `--certificate-oidc-issuer ${issuer}`,
    ]);
    assert.ok(!log.includes("gh attestation verify "), `gh verified too; one verifier is enough:\n${log}`);
    assert.ok(!stderr.includes("WARNING"), `a verified install warned:\n${stderr}`);
    wantAll(stderr, ["run 'kman' to start"]);
  });

  test("gh verifies the archive's attestation when there is no cosign", async (t) => {
    const installer = await Installer.create(t, { gh: "attestation" });
    const candidate = await release(t, "v0.2.0-rc.1");
    const { stderr } = await installer.install(t, candidate, { KMAN_VERSION: "v0.2.0-rc.1" });
    await installer.wantInstalled();
    wantAll(await installer.log(), [
      "gh attestation verify ",
      candidate.archive,
      "--repo kiranscript/kman",
      "--bundle ",
      "kman_0.2.0-rc.1.intoto.jsonl",
      `--cert-identity ${identityPrefix}v0.2.0-rc.1 `,
      `--cert-oidc-issuer ${issuer}`,
      "--deny-self-hosted-runners",
    ]);
    assert.ok(!stderr.includes("WARNING"), `a verified install warned:\n${stderr}`);
  });

  test("an archive whose checksum differs is refused", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    const tampered = await release(t);
    tampered.files.set(tampered.archive, Buffer.concat([tampered.files.get(tampered.archive)!, Buffer.alloc(1)]));
    wantAll((await installer.refuse(t, tampered)).stderr, ["checksum"]);
  });

  test("an archive the checksums don't list is refused", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    const unlisted = await release(t);
    unlisted.files.set("checksums.txt", Buffer.from(`${"0".repeat(64)}  kman_0.1.0_plan9_amd64.zip\n`));
    await installer.refuse(t, unlisted);
  });

  test("a signature that does not verify is refused, and no other verifier is asked", async (t) => {
    const installer = await Installer.create(t, { cosign: 1, gh: "attestation" });
    await installer.refuse(t, await release(t));
    const log = await installer.log();
    wantAll(log, ["cosign verify-blob"]);
    assert.ok(!log.includes("gh attestation verify "), `a failed cosign check fell through to gh:\n${log}`);
  });

  test("with no verifier, or a gh too old to be one, it installs with a loud warning", async (t) => {
    const installer = await Installer.create(t, { gh: "too old" });
    const { stderr } = await installer.install(t, await release(t));
    await installer.wantInstalled();
    wantAll(stderr, ["WARNING", "NOT verified", "KMAN_REQUIRE_SIGNATURE=1"]);
  });

  test("with no verifier, it refuses when a signature is required", async (t) => {
    const installer = await Installer.create(t);
    await installer.refuse(t, await release(t), { KMAN_REQUIRE_SIGNATURE: "1" });
  });

  test("a tag that is not a version is refused", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    await installer.refuse(t, await release(t), { KMAN_VERSION: "main" });
  });

  test("KMAN_ARCH picks the arm64 archive", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    const { stderr } = await installer.install(t, await release(t, "v0.4.0", "arm64"), { KMAN_VERSION: "v0.4.0", KMAN_ARCH: "arm64" });
    assert.ok(existsSync(join(installer.bin, "kman.exe")), "the arm64 kman.exe was not installed");
    wantAll(stderr, ["windows/arm64"]);
  });

  test("it installs to Programs\\kman in LOCALAPPDATA by default", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    await installer.install(t, await release(t), { KMAN_INSTALL_DIR: undefined });
    await installer.wantInstalled(join(installer.localAppData, "Programs", "kman"));
  });

  test("it adds its folder to the user's PATH once", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    const bin = installer.windowsPath(installer.bin);
    const usual = await release(t);
    await writeFile(installer.pathFile, "C:\\Windows\\System32;C:\\Tools");
    for (const dir of [bin, `${bin}\\`]) {
      await installer.install(t, usual, {
        KMAN_NO_MODIFY_PATH: undefined,
        KMAN_PATH_FILE: installer.windowsPath(installer.pathFile),
        KMAN_INSTALL_DIR: dir,
      });
      assert.equal((await readFile(installer.pathFile, "utf8")).trim(), `C:\\Windows\\System32;C:\\Tools;${bin}`, `after installing to ${dir}`);
    }
  });

  test("it works evaluated by Invoke-Expression, as the quickstart runs it", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    await installer.install(t, await release(t), {}, true);
    await installer.wantInstalled();
  });

  // The script's text, checked on every system.
  test("the script pins the workflow's exact identity, and keeps its safeguards", async () => {
    const text = await readFile(script, "utf8");
    wantAll(text, [
      "https://github.com/$Repo/.github/workflows/release.yml@refs/tags/$Tag",
      issuer,
      "Get-FileHash",
      "Unblock-File",
      "KMAN_REQUIRE_SIGNATURE",
      "KMAN_NO_MODIFY_PATH",
    ]);
    assert.doesNotMatch(text, /identity-regex/, "it must pin the tag's exact identity");
  });
});
