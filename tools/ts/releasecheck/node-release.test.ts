// The release of the Node build (.goreleaser.yaml, release.yml, packaging/node) and its dry run (release-node.yml).
import assert from "node:assert/strict";
import { test } from "node:test";
import { actionOf, assertIncludes, read, readWorkflow, scriptOf, stepsUsing, targets } from "./repo.ts";

const { on, permissions, jobs } = readWorkflow("release-node.yml");
const goreleaser = "goreleaser/goreleaser-action";
const serverOS = (readWorkflow("ci.yml").jobs.server.strategy as { matrix: { os: string[] } }).matrix.os;

// By construction: whatever a step tries, it has nothing to publish with.
test("the dry run can't publish", () => {
  assert.deepEqual(Object.keys(on), ["pull_request"], "a tag must not start it");
  assert.deepEqual(permissions, { contents: "read" });
  for (const [id, job] of Object.entries(jobs)) assert.equal(job.permissions, undefined, `job ${id} needs only the read-only default`);
  const text = read(".github/workflows/release-node.yml") + read(".github/actions/build-node/action.yml");
  for (const never of [/secrets\s*[.[]/, /secrets: inherit/, /github\s*\.\s*token/i, /GITHUB_TOKEN/, /login-action/, /actions\/attest/, /docker push/, /gh release (create|upload|edit)/, /sign-blob/, /cosign sign/, /git push/]) {
    assert.doesNotMatch(text, never);
  }
  const runs = Object.values(jobs).flatMap((job) => stepsUsing(job, goreleaser));
  assert.equal(runs.length, 2);
  for (const { with: { args } } of runs) assert.match(args, /^release --snapshot --clean --skip=sign(,|$)/);
});

test("the dry run builds every target on its own system, twice, with the dashboard built before", () => {
  const { build, package: packaged, rebuild } = jobs;
  const { matrix } = build.strategy as { matrix: { os: string[]; copy: string[] } };
  // The systems CI's server job tests, one a target.
  assert.deepEqual(matrix, { os: serverOS, copy: ["first", "second"] });
  assert.equal(matrix.os.length, targets.length);
  assert.deepEqual([build.needs, packaged.needs, rebuild.needs], [["dashboard"], ["build"], ["package"]]);
  assertIncludes(scriptOf(jobs.dashboard), ["npm --prefix web run build", "The dashboard's pages are not built"], "the dashboard job");
  assert.ok(build.steps.some((step) => actionOf(step) === "./.github/actions/build-node"));
  for (const [job, copy] of [[packaged, "first"], [rebuild, "second"]] as const) {
    const download = job.steps.findIndex((step) => step.with.pattern === `kman-${copy}-*` && step.with.path === "server/release");
    assert.ok(download >= 0 && download < job.steps.findIndex((step) => actionOf(step) === goreleaser), copy);
  }
  assertIncludes(scriptOf(rebuild), ["sh scripts/compare-checksums.sh dist/checksums.txt first/checksums.txt"], "the rebuild");
});

test("the dry run tries everything it made", () => {
  assertIncludes(
    scriptOf(jobs.package),
    ["scripts/release-sizes.sh", "docker.md compose", "dnf install", "homebrew-formula.sh", "scoop-manifest.sh", "winget-manifest.sh", "tools/ts/release/rehearse.ts", ...targets.map((target) => `${target}.`)],
    "the package job",
  );
  assert.deepEqual((jobs.install.strategy as { matrix: unknown }).matrix, { os: ["ubuntu-24.04", "macos-15", "windows-2025"] });
  assert.deepEqual([jobs.install.env["KMAN_REQUIRE_SIGNATURE"], jobs.install.env["KMAN_NO_MODIFY_PATH"]], ["1", "1"]);
  assertIncludes(scriptOf(jobs.install), ["sh install.sh", "-File install.ps1", "signature OK ($tool", "libatomic.so.1 => not found"], "the install job");
  assertIncludes(scriptOf(jobs.upgrade), ["server/testing/unit/package.check.ts"], "the upgrade job");
  assertIncludes(scriptOf(jobs["node-pins"]), ["node server/scripts/node-runtime.ts"], "the job for Node's hashes");
  const { paths } = on.pull_request as { paths: string[] };
  for (const want of [".goreleaser.yaml", "Dockerfile", ".github/workflows/release.yml", ".github/workflows/release-node.yml", ".github/actions/build-node/**", "packaging/**", "server/build.mjs", "server/node-runtime.json", "server/package.json", "tools/ts/release/**", "install.sh", "install.ps1", "scripts/**"]) {
    assert.ok(paths.includes(want), want);
  }
});

// Post-cutover (#325): a pushed v* tag releases and rebuilds the Node build on all six targets, with no Go toolchain.
test("a tag releases and rebuilds the Node build on every target without Go", () => {
  const release = readWorkflow("release.yml");
  const { dashboard, build, release: pub, "rebuild-dashboard": rebuildDash, "rebuild-build": rebuildBuild, rebuild } = release.jobs;
  assert.ok(dashboard && build && pub && rebuildDash && rebuildBuild && rebuild, "missing Node build/rebuild jobs in release.yml");
  assert.deepEqual([build.needs, pub.needs], [["dashboard"], ["build"]]);
  assert.deepEqual([rebuildDash.needs, rebuildBuild.needs, rebuild.needs], [["release"], ["rebuild-dashboard"], ["release", "rebuild-build"]]);
  for (const job of [build, rebuildBuild]) {
    assert.deepEqual((job.strategy as { matrix: { os: string[] } }).matrix, { os: serverOS });
    const buildStep = job.steps.find((step) => actionOf(step) === "./.github/actions/build-node");
    assert.ok(buildStep, "missing build-node action");
    assert.equal(buildStep.with.version, "${{ github.ref_name }}");
  }
  assertIncludes(scriptOf(rebuildBuild), ["another-folder"], "rebuild-build uses another folder");
  for (const [job, pattern] of [[pub, "kman-release-*"], [rebuild, "kman-rebuild-*"]] as const) {
    const download = job.steps.findIndex((step) => step.with.pattern === pattern && step.with.path === "server/release");
    assert.ok(download >= 0 && download < job.steps.findIndex((step) => actionOf(step) === goreleaser), pattern);
  }
  const text = read(".github/workflows/release.yml");
  assert.doesNotMatch(text, /setup-go|govulncheck|goreleaser\.node/);
});
