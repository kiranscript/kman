import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { assertIncludes, checksumsFor, owner, type Ran, readJob, runScript, scriptOf, slug, stableOnly, stepsUsing, tempDir, without } from "./repo.ts";

function formula(t: TestContext, tag: string, checksums: string): Ran {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "checksums.txt"), checksums);
  return runScript(dir, "homebrew-formula.sh", [tag, "checksums.txt"]);
}

const { text: checksums, sums } = checksumsFor("1.2.3");

// The formula installs the release archive for the machine, pinned by the SHA-256 from the release's signed checksums.
test("the formula pins each archive by its checksum", (t) => {
  const { ok, all: out } = formula(t, "v1.2.3", checksums);
  assert.ok(ok, out);
  for (const target of ["darwin_amd64", "darwin_arm64", "linux_amd64", "linux_arm64"]) {
    const url = `url "https://github.com/${slug}/releases/download/v1.2.3/kman_1.2.3_${target}.tar.gz"`;
    assert.ok(out.split(url)[1]?.trimStart().startsWith(`sha256 "${sums[target]}"`), `${target} is not installed with its checksum:\n${out}`);
  }
  // kman version prints the version, then the commit and build time: the test reads the first line (v0.3.1's brew job
  // failed on .strip).
  const versionTest = 'assert_equal "kman v#{version}", shell_output("#{bin}/kman version").lines.first.chomp';
  assertIncludes(out, ["class Kman < Formula", 'version "1.2.3"', 'bin.install "kman"', versionTest], "the formula");
  assert.doesNotMatch(out, /windows|\.deb/, "Homebrew cannot install it");
  // on_macos, then on_linux, each with on_arm, then on_intel.
  const [mac, linux] = out.split("on_linux do");
  assert.ok(linux && mac.includes("on_macos do"), out);
  for (const [goos, part] of [["darwin", mac], ["linux", linux]]) {
    const [arm, intel] = part.split("on_intel do");
    assert.ok(intel && arm.includes("on_arm do"), part);
    assert.ok(arm.includes(`_${goos}_arm64.tar.gz`) && !arm.includes("_amd64.tar.gz"), arm);
    assert.ok(intel.includes(`_${goos}_amd64.tar.gz`) && !intel.includes("_arm64.tar.gz"), intel);
  }
});

test("the formula fails without every archive", (t) => {
  assert.ok(!formula(t, "v1.2.3", without(checksums, "_darwin_arm64.tar.gz")).ok);
});

test("the formula needs a semver tag", (t) => {
  assert.ok(!formula(t, "1.2.3", checksums).ok);
});

// For stable releases only, and only once the verify job has checked the release's signature: the formula pins the
// checksums that signature covers. The job pushes with a deploy key for the tap alone, and its token stays read-only.
test("the release publishes the formula once verified", () => {
  const job = readJob("release.yml", "homebrew");
  assert.ok(job.needs.includes("release") && job.needs.includes("verify"), job.needs.join(", "));
  assert.equal(job.if, stableOnly, "no formula for a release candidate");
  assert.deepEqual(job.permissions, { contents: "read" });
  const taps = stepsUsing(job, "actions/checkout").filter((step) => step.with.repository === `${owner}/homebrew-tap`);
  assert.ok(taps.length > 0, "the tap is not checked out");
  for (const step of taps) assert.equal(step.with["ssh-key"], "${{ secrets.HOMEBREW_TAP_DEPLOY_KEY }}");
  assertIncludes(scriptOf(job), ["sh scripts/homebrew-formula.sh", "Formula/kman.rb", "ruby -c", "git push"], "job homebrew");
});

// SPEC §15 step 6: after release, Homebrew installs the formula on macOS, and nothing it installed is quarantined (kman
// is not notarized, so a quarantined executable would not run).
test("the post release jobs install the formula unquarantined", () => {
  const job = readJob("release.yml", "brew");
  assert.deepEqual([job.needs, job.runsOn, job.permissions], [["homebrew"], "macos-latest", { contents: "read" }]);
  assertIncludes(scriptOf(job), [`brew install ${owner}/tap/kman`, "com.apple.quarantine", 'grep -Fx "kman $TAG"', `brew test ${owner}/tap/kman`], "job brew");
});
