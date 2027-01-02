import assert from "node:assert/strict";
import { test } from "node:test";
import { actionOf, assertIncludes, type Job, readJob, readWorkflow, scriptOf, stepsUsing, targets, workflowNames } from "./repo.ts";

const goreleaser = "goreleaser/goreleaser-action";
const exact = /^v\d+\.\d+\.\d+$/;

// The signing identity in SPEC §15 names release.yml at the tag, so the workflow must run only for a pushed v* tag.
test("release runs only for a pushed v tag", () => {
  assert.deepEqual(readWorkflow("release.yml").on, { push: { tags: ["v*"] } });
});

// It gets only the scopes publishing needs: the release, the OIDC token for keyless signing, the attestations, and the
// image.
test("only the release job writes", () => {
  for (const [id, { permissions }] of Object.entries(readWorkflow("release.yml").jobs)) {
    if (id === "release") {
      assert.deepEqual(permissions, { contents: "write", "id-token": "write", attestations: "write", packages: "write" });
      continue;
    }
    if (permissions === undefined) continue;
    assert.ok(typeof permissions === "object" && permissions !== null, `job ${id}: ${JSON.stringify(permissions)}`);
    const writes = Object.entries(permissions).filter(([scope, level]) => level === "write" && scope !== "id-token" && scope !== "attestations");
    assert.deepEqual(writes, [], `job ${id}`);
  }
});

// The same version wherever the repository runs it, so the snapshot and the rebuild use the release's tool.
test("GoReleaser is OSS at one exact version", () => {
  const runs = workflowNames().flatMap((name) => Object.values(readWorkflow(name).jobs).flatMap((job) => stepsUsing(job, goreleaser)));
  for (const run of runs) assert.equal(run.with.distribution, "goreleaser");
  const versions = new Set(runs.map((run) => run.with.version));
  assert.equal(versions.size, 1, [...versions].join(", "));
  assert.match([...versions][0], exact);
  assert.equal(stepsUsing(readJob("release.yml", "release"), goreleaser).length, 1);
});

// cosign v3 writes the standard Sigstore bundle that install.sh and the verify docs expect.
test("the release job installs cosign v3", () => {
  const steps = stepsUsing(readJob("release.yml", "release"), "sigstore/cosign-installer");
  assert.equal(steps.length, 1);
  assert.match(steps[0].with["cosign-release"], /^v3\.\d+\.\d+$/);
});

// The same config, unsigned and unpublished.
test("pull requests touching release config get a snapshot dry run", () => {
  const { on, jobs } = readWorkflow("release-node.yml");
  assert.deepEqual(Object.keys(on), ["pull_request"]);
  const { paths } = on.pull_request as { paths: string[] };
  for (const want of [".goreleaser.yaml", "Dockerfile", "install.sh", "install.ps1", "scripts/**", ".github/workflows/release.yml", ".github/workflows/release-node.yml"]) {
    assert.ok(paths.includes(want), `the paths lack ${want}`);
  }
  for (const [id, job] of Object.entries(jobs)) assert.equal(job.permissions, undefined, `job ${id} needs only the read-only default`);
  const runs = Object.values(jobs).flatMap((job) => stepsUsing(job, goreleaser));
  assert.equal(runs.length, 2);
  for (const run of runs) {
    const args = run.with.args.split(/\s+/);
    for (const want of ["release", "--snapshot", "--clean"]) assert.ok(args.includes(want), `${args.join(" ")} lacks ${want}`);
    const skipped = args.filter((arg) => arg.startsWith("--skip=")).flatMap((arg) => arg.slice("--skip=".length).split(","));
    assert.ok(skipped.includes("sign"), "a pull request has no signing identity");
  }
  assertIncludes(scriptOf(jobs.package), [...targets.map((target) => `${target}.`), "spdx.json"], "the package job");
});

// The installer runs with gh as the only verifier, then again once cosign is there.
function installsWithEachVerifier(job: Job, installer: string): boolean {
  const cosign = job.steps.findIndex((step) => actionOf(step) === "sigstore/cosign-installer");
  const installs = (from: number, to?: number): boolean => job.steps.slice(from, to).some((step) => step.run.includes(installer));
  return cosign >= 0 && installs(0, cosign) && installs(cosign);
}

// release.yml checks its own release: the documented verify commands, a rebuild compared by checksum, and the
// installers with each verifier.
test("the post release jobs check the published release", () => {
  const { jobs } = readWorkflow("release.yml");
  const direct = { verify: "sh scripts/verify-release.sh", install: "sh install.sh", "install-windows": "KMAN_REQUIRE_SIGNATURE" };
  for (const [id, want] of Object.entries(direct)) {
    assert.ok(jobs[id], `release.yml has no ${id} job`);
    assert.deepEqual(jobs[id].needs, ["release"], id);
    assertIncludes(scriptOf(jobs[id]), [want], `job ${id}`);
  }
  assert.deepEqual([jobs["rebuild-dashboard"]?.needs, jobs["rebuild-build"]?.needs, jobs.rebuild?.needs], [["release"], ["rebuild-dashboard"], ["release", "rebuild-build"]]);
  assertIncludes(scriptOf(jobs.rebuild), ["sh scripts/compare-checksums.sh"], "job rebuild");
  for (const step of stepsUsing(jobs.rebuild, goreleaser)) assertIncludes(step.with.args, ["--skip=publish,sign,sbom,docker,announce,validate"], "the rebuild");
  assert.ok(JSON.stringify(jobs.install.strategy).includes("macos"), "install.sh is tried on Linux and macOS");
  assertIncludes(scriptOf(jobs.install), ["KMAN_REQUIRE_SIGNATURE=1"], "job install");
  assert.ok(installsWithEachVerifier(jobs.install, "sh install.sh"), "job install");
  assert.equal(jobs["install-windows"].runsOn, "windows-latest");
  assert.ok(installsWithEachVerifier(jobs["install-windows"], "install.ps1"), "job install-windows");
});

// GoReleaser takes the version from git describe, which picks one tag at random when several point at the same commit.
// v0.3.0 was tagged on the commit v0.3.0-rc.1 had proved, and its release job tried to publish v0.3.0-rc.1 again
// (immutable, so it failed).
test("every goreleaser run builds the pushed tag", () => {
  const runs = Object.values(readWorkflow("release.yml").jobs).flatMap((job) => stepsUsing(job, goreleaser));
  assert.ok(runs.length >= 2, "want the release and the rebuild");
  for (const run of runs) assert.equal(run.env.GORELEASER_CURRENT_TAG, "${{ github.ref_name }}");
});

test("release rebuild and dry run build frontend with pinned node", () => {
  for (const { workflow, id } of [
    { workflow: "release.yml", id: "dashboard" },
    { workflow: "release.yml", id: "rebuild-dashboard" },
    { workflow: "release-node.yml", id: "dashboard" },
  ]) {
    const where = `${workflow}: job ${id}`;
    const job = readJob(workflow, id);
    const setupNodes = stepsUsing(job, "actions/setup-node");
    assert.equal(setupNodes.length, 1, where);
    assert.equal(setupNodes[0].with["node-version-file"], "server/package.json", where);
    assert.equal(setupNodes[0].with["package-manager-cache"], "false", `${where}: release builds must not reuse the npm cache`);
    assertIncludes(scriptOf(job), ["npm --prefix web ci", "npm --prefix web run build"], where);
    const node = job.steps.findLastIndex((step) => actionOf(step) === "actions/setup-node");
    const web = job.steps.findLastIndex((step) => step.run.includes("npm --prefix web run build"));
    const upload = job.steps.findLastIndex((step) => actionOf(step) === "actions/upload-artifact");
    assert.ok(node >= 0 && node < web && web < upload, `${where}: setup-node (${node}) and the web build (${web}) must run before artifact upload (${upload})`);
  }
});

test("CI builds the dashboard and tests it in a browser", () => {
  const job = readJob("ci.yml", "dashboard-browser");
  assert.equal(job.strategy, undefined);
  assert.ok(stepsUsing(job, "actions/setup-node").some((step) => step.with["node-version"] === "24"));
  assertIncludes(scriptOf(job), ["ci", "run check:api", "run typecheck", "run test", "run build", "run test:e2e"].map((command) => `npm --prefix web ${command}`), "dashboard-browser");
  // The Node kman takes the dashboard in as it is built.
  const node = scriptOf(readJob("ci.yml", "dashboard-browser-node"));
  const steps = ["web run build", "server run build", "web run test:e2e:node"].map((command) => node.indexOf(`npm --prefix ${command}`));
  assert.ok(steps[0] >= 0 && steps[0] < steps[1] && steps[1] < steps[2], node);
});
