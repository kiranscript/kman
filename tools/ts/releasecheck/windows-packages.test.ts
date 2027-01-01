import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { assertIncludes, checksumsFor, type Fields, owner, project, type Ran, readJob, runScript, scriptOf, slug, stableOnly, stepsUsing, tempDir, without } from "./repo.ts";

const { text: checksums, sums } = checksumsFor("1.2.3");
const archive = (target: string): string => `https://github.com/${slug}/releases/download/v1.2.3/kman_1.2.3_${target}.zip`;

function scoop(t: TestContext, tag: string, text: string): Ran {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "checksums.txt"), text);
  return runScript(dir, "scoop-manifest.sh", [tag, "checksums.txt"]);
}

function winget(t: TestContext, tag: string, text: string): Ran & { manifest: (kind: string) => unknown } {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "checksums.txt"), text);
  const ran = runScript(dir, "winget-manifest.sh", [tag, "checksums.txt", "winget"]);
  // As text: a digest of digits alone is not a number.
  return { ...ran, manifest: (kind) => parse(fs.readFileSync(path.join(dir, "winget", `${owner}.${project}${kind}.yaml`), "utf8"), { schema: "failsafe" }) };
}

test("scoop manifest pins both windows archives by checksum", (t) => {
  const { ok, all } = scoop(t, "v1.2.3", checksums);
  assert.ok(ok, all);
  type Manifest = { version: string; license: string; bin: string; homepage: string; architecture: Record<string, { url: string; hash: string }>; autoupdate: { hash: { url: string } } };
  const manifest = JSON.parse(all) as Manifest;
  assert.deepEqual([manifest.version, manifest.license, manifest.bin, manifest.homepage], ["1.2.3", "Apache-2.0", "kman.exe", `https://github.com/${slug}`]);
  for (const [arch, target] of [["64bit", "windows_amd64"], ["arm64", "windows_arm64"]]) {
    const { url, hash } = manifest.architecture[arch];
    assert.deepEqual([url, hash.toLowerCase()], [archive(target), sums[target]]);
  }
  assert.equal(manifest.autoupdate.hash.url, "$baseurl/checksums.txt");
});

test("scoop manifest fails without every windows archive and semver tag", (t) => {
  for (const drop of ["_windows_amd64.zip", "_windows_arm64.zip"]) assert.ok(!scoop(t, "v1.2.3", without(checksums, drop)).ok, `without ${drop}`);
  assert.ok(!scoop(t, "1.2.3", checksums).ok, "a tag without the v");
});

test("winget manifest pins both windows archives by checksum", (t) => {
  const { ok, all, manifest } = winget(t, "v1.2.3", checksums);
  assert.ok(ok, all);
  const has = (kind: string, want: Fields): Fields => {
    const found = manifest(kind) as Fields;
    assert.partialDeepStrictEqual(found, { PackageIdentifier: `${owner}.${project}`, PackageVersion: "1.2.3", ...want });
    return found;
  };
  has("", { DefaultLocale: "en-US", ManifestType: "version" });
  has(".locale.en-US", { Publisher: owner, PackageName: "kman", License: "Apache-2.0", ManifestType: "defaultLocale" });
  const installer = has(".installer", { InstallerType: "zip", NestedInstallerType: "portable", ManifestType: "installer" });
  assert.deepEqual(installer.NestedInstallerFiles, [{ RelativeFilePath: "kman.exe", PortableCommandAlias: "kman" }]);
  const installers = installer.Installers as { Architecture: string; InstallerUrl: string; InstallerSha256: string }[];
  for (const [arch, target] of [["x64", "windows_amd64"], ["arm64", "windows_arm64"]]) {
    const found = installers.findLast((i) => i.Architecture === arch);
    assert.deepEqual([found?.InstallerUrl, found?.InstallerSha256.toLowerCase()], [archive(target), sums[target]], arch);
  }
});

test("winget manifest fails without every windows archive and semver tag", (t) => {
  for (const drop of ["_windows_amd64.zip", "_windows_arm64.zip"]) assert.ok(!winget(t, "v1.2.3", without(checksums, drop)).ok, `without ${drop}`);
  assert.ok(!winget(t, "1.2.3", checksums).ok, "a tag without the v");
});

const renders = ["sh scripts/scoop-manifest.sh", "jq empty", "sh scripts/winget-manifest.sh"];

test("the release renders and validates windows package manifests once verified", () => {
  const job = readJob("release.yml", "windows-packages");
  assert.ok(job.needs.includes("release") && job.needs.includes("verify"), job.needs.join(", "));
  assert.equal(job.if, stableOnly);
  assert.deepEqual(job.permissions, { contents: "read" });
  assertIncludes(scriptOf(job), renders, "job windows-packages");
  assert.ok(stepsUsing(job, "actions/upload-artifact").length > 0, "the manifests are not uploaded");
});

test("the snapshot renders windows package manifests", () => {
  assertIncludes(scriptOf(readJob("release-snapshot.yml", "snapshot")), renders, "the snapshot job");
});
