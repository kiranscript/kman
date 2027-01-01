// install.sh, run against a fake release in a home and a PATH of its own.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { kmanArgs } from "./lib/kman.ts";
import { linkTools, needsUnix, runProgram, type Ran } from "./lib/program.ts";
import { identityPrefix, issuer, serveRelease, unixRelease, wantAll, type Release, type Verifiers } from "./lib/release.ts";
import { repo } from "./lib/repo.ts";
import { group, type T } from "./lib/suite.ts";

class Installer {
  readonly bin: string;
  readonly #home: string;
  readonly #path: string;
  readonly #log: string;

  private constructor(root: string) {
    this.#home = join(root, "home");
    this.bin = join(this.#home, "bin");
    this.#path = join(root, "path");
    this.#log = join(root, "verifier.log");
  }

  static async create(t: T, { cosign, gh }: Verifiers = {}): Promise<Installer> {
    needsUnix(t, "curl");
    const installer = new Installer(await t.tempDir());
    await mkdir(installer.#home);
    await linkTools(installer.#path, "curl");
    const stub = (name: string, end: string) =>
      writeFile(join(installer.#path, name), `#!/bin/sh\necho "${name} $*" >> '${installer.#log}'\n${end}\n`, { mode: 0o755 });
    if (cosign !== undefined) await stub("cosign", `exit ${cosign}`);
    if (gh) await stub("gh", `case "$*" in *--help*) exit ${gh === "attestation" ? 0 : 1} ;; esac`);
    return installer;
  }

  run(url: string, vars: Record<string, string> = {}): Promise<Ran> {
    const env = { PATH: this.#path, HOME: this.#home, KMAN_INSTALL_DIR: this.bin, KMAN_RELEASES_URL: url, ...vars };
    return runProgram("/bin/sh", [join(repo, "install.sh")], { env });
  }

  /** Installs a release, which must work. */
  async install(t: T, release: Release, vars?: Record<string, string>): Promise<Ran> {
    const ran = await this.run(await serveRelease(t, release), vars);
    assert.equal(ran.code, 0, ran.stderr);
    const { stdout } = await runProgram(join(this.bin, "kman"), kmanArgs(["version"]), { env: {} });
    assert.match(stdout, /^kman /, "the installed kman does not run");
    return ran;
  }

  /** Makes ldd, the program that lists the libraries a program needs, say this. */
  async ldd(says: string, version = "ldd (GNU libc) 2.39"): Promise<void> {
    await rm(join(this.#path, "ldd"), { force: true });
    await writeFile(join(this.#path, "ldd"), `#!/bin/sh\nif [ "$1" = --version ]; then echo '${version}' >&2; else echo '${says}'; fi\nexit 1\n`, { mode: 0o755 });
  }

  /** Tries to install a release, which must fail and install nothing. */
  async refuse(t: T, release: Release, vars?: Record<string, string>): Promise<Ran> {
    const ran = await this.run(await serveRelease(t, release), vars);
    assert.notEqual(ran.code, 0, `install.sh accepted it:\n${ran.stderr}`);
    assert.ok(!existsSync(join(this.bin, "kman")), "kman was installed");
    return ran;
  }

  /** What the verifiers were called with. */
  async log(): Promise<string> {
    return existsSync(this.#log) ? readFile(this.#log, "utf8") : "";
  }
}

group("install", (test) => {
  test("cosign verifies the checksums' signature against the tag's identity", async (t) => {
    const installer = await Installer.create(t, { cosign: 0, gh: "attestation" });
    const { stderr } = await installer.install(t, await unixRelease("v0.1.0"));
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
  });

  test("gh verifies the archive's attestation when there is no cosign", async (t) => {
    const installer = await Installer.create(t, { gh: "attestation" });
    const release = await unixRelease("v0.2.0-rc.1");
    await installer.install(t, release, { KMAN_VERSION: "v0.2.0-rc.1" });
    wantAll(await installer.log(), [
      "gh attestation verify ",
      release.archive,
      "--repo kiranscript/kman",
      "--bundle ",
      "kman_0.2.0-rc.1.intoto.jsonl",
      `--cert-identity ${identityPrefix}v0.2.0-rc.1 `,
      `--cert-oidc-issuer ${issuer}`,
      "--deny-self-hosted-runners",
    ]);
  });

  test("an archive whose checksum differs is refused", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    const release = await unixRelease("v0.1.0");
    release.files.set(release.archive, Buffer.concat([release.files.get(release.archive)!, Buffer.alloc(1)]));
    wantAll((await installer.refuse(t, release)).stderr, ["checksum"]);
  });

  test("an archive the checksums don't list is refused", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    const release = await unixRelease("v0.1.0");
    release.files.set("checksums.txt", Buffer.from(`${"0".repeat(64)}  kman_0.1.0_plan9_amd64.tar.gz\n`));
    await installer.refuse(t, release);
  });

  test("a signature that does not verify is refused, and no other verifier is asked", async (t) => {
    const installer = await Installer.create(t, { cosign: 1, gh: "attestation" });
    await installer.refuse(t, await unixRelease("v0.1.0"));
    const log = await installer.log();
    wantAll(log, ["cosign verify-blob"]);
    assert.ok(!log.includes("gh attestation verify "), `a failed cosign check fell through to gh:\n${log}`);
  });

  test("with no verifier, or a gh too old to be one, it installs with a loud warning", async (t) => {
    const installer = await Installer.create(t, { gh: "too old" });
    const { stderr } = await installer.install(t, await unixRelease("v0.1.0"));
    wantAll(stderr, ["WARNING", "NOT verified", "KMAN_REQUIRE_SIGNATURE=1"]);
  });

  test("with no verifier, it refuses when a signature is required", async (t) => {
    const installer = await Installer.create(t);
    await installer.refuse(t, await unixRelease("v0.1.0"), { KMAN_REQUIRE_SIGNATURE: "1" });
  });

  test("a tag that is not a version is refused", async (t) => {
    const installer = await Installer.create(t, { cosign: 0 });
    await installer.refuse(t, await unixRelease("v0.1.0"), { KMAN_VERSION: "main" });
  });

  test("a system library that kman needs and is missing is named, and nothing is installed", async (t) => {
    if (process.platform !== "linux") t.skip("only Linux builds need libraries of the system's");
    const installer = await Installer.create(t, { cosign: 0 });
    await installer.ldd("\tlibatomic.so.1 => not found\n\tlibc.so.6 => /lib/libc.so.6 (0x0000)");
    const { stderr } = await installer.refuse(t, await unixRelease("v0.1.0"));
    wantAll(stderr, ["\n  libatomic.so.1 => not found\n", "apt-get install libstdc++6 libgcc-s1 libatomic1", "dnf install ", "nothing was installed"]);
    assert.ok(!stderr.includes("libc.so.6 =>"), `it names one that is there:\n${stderr}`);
  });

  test("on a musl system it points to the container image", async (t) => {
    if (process.platform !== "linux") t.skip("only Linux builds need libraries of the system's");
    const installer = await Installer.create(t, { cosign: 0 });
    await installer.ldd("Error loading shared library ld-linux-x86-64.so.2: No such file or directory (needed by kman)", "musl libc (x86_64)");
    wantAll((await installer.refuse(t, await unixRelease("v0.1.0"))).stderr, ["ld-linux-x86-64.so.2", "musl systems such as Alpine", "ghcr.io/kiranscript/kman"]);
  });
});
