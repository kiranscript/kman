// The release of the Node build (.goreleaser.node.yaml, packaging/node) and its dry run (release-node.yml). It must make
// what .goreleaser.yaml makes, so whatever the other checks say of that file holds here too: every difference is listed.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileInfo, Goreleaser } from "./goreleaser.ts";
import { actionOf, assertIncludes, type Fields, read, readWorkflow, readYAML, scriptOf, stepsUsing, targets } from "./repo.ts";

const today = readYAML(".goreleaser.yaml") as Goreleaser & Fields;
const node = readYAML(".goreleaser.node.yaml") as Goreleaser & Fields;
const { on, permissions, jobs } = readWorkflow("release-node.yml");
const goreleaser = "goreleaser/goreleaser-action";

// The places where two settings differ, as "a.0.b". A list of words is one setting.
function differences(a: unknown, b: unknown, at = ""): string[] {
  const words = (list: unknown): boolean => Array.isArray(list) && list.every((one) => typeof one === "string");
  if (words(a) && words(b)) return JSON.stringify(a) === JSON.stringify(b) ? [] : [at];
  if (typeof a === "object" && typeof b === "object" && a && b && Array.isArray(a) === Array.isArray(b)) {
    const [left, right] = [a as Fields, b as Fields];
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) => differences(left[key], right[key], at ? `${at}.${key}` : key));
  }
  return a === b ? [] : [at];
}

test("the Node release differs from today's only where it must", () => {
  const files = (config: Goreleaser): unknown => ({ ...config, archives: config.archives.map((one) => ({ ...one, files: undefined })), nfpms: config.nfpms.map((one) => ({ ...one, contents: undefined })) });
  assert.deepEqual(differences(files(today), files(node)).sort(), [
    "before", // the packages' SBOMs
    "builds.0.env", "builds.0.flags", "builds.0.ldflags", "builds.0.main", // Go's
    "builds.0.no_main_check", "builds.0.tool", // takes the executables that are there
    "dockers_v2.0.dockerfile", "dockers_v2.0.extra_files",
    "gomod",
    "nfpms.0.bindir", // the launcher is /usr/bin/kman
    "nfpms.0.overrides", // the libraries it needs
    "sboms.0.args", "sboms.0.cmd",
    "snapshot.version_template",
  ]);
  // Every file that is shipped today, and these beside it.
  const added = (a: { src: string; dst?: string }[], b: { src: string; dst?: string }[]): string[] => {
    const name = (one: { src: string; dst?: string }): string => one.dst ?? one.src;
    assert.deepEqual(a.map(name).filter((one) => !b.map(name).includes(one)), []);
    return b.map(name).filter((one) => !a.map(name).includes(one));
  };
  assert.deepEqual(added(today.archives[0].files, node.archives[0].files), ["NOTICE-third-party"]);
  assert.deepEqual(added(today.nfpms[0].contents, node.nfpms[0].contents), [
    "/usr/bin/kman", "/usr/lib/kman/kman-harden.node", "/usr/lib/kman/fast-mode.conf", "/usr/share/doc/kman/NOTICE-third-party", "/usr/share/doc/kman/kman.spdx.json",
  ]);
});

test("the Node release is reproducible, and root owns what the packages install", () => {
  const fixed: FileInfo = { owner: "root", group: "root", mtime: "{{ .CommitDate }}" };
  for (const { src, info } of node.archives[0].files) assert.deepEqual(info, fixed, src);
  for (const { dst, file_info: info } of node.nfpms[0].contents) assert.deepEqual(info, { ...fixed, mode: dst === "/usr/bin/kman" ? 0o755 : 0o644 }, dst);
});

test("the packages declare the libraries that Node links to", () => {
  const { deb, rpm } = node.nfpms[0].overrides!;
  assert.deepEqual(deb, { dependencies: ["libc6 (>= 2.28)", "libstdc++6 (>= 5.2)", "libgcc-s1", "libatomic1"] });
  assert.deepEqual(rpm, { dependencies: ["libc.so.6(GLIBC_2.28)(64bit)", "libstdc++.so.6(GLIBCXX_3.4.21)(64bit)", "libgcc_s.so.1()(64bit)", "libatomic.so.1()(64bit)"] });
});

const lines = (file: string, words: string): string[] => read(file).split("\n").filter((line) => new RegExp(`^(${words}) `).test(line));

test("the image of the Node build is today's on a base with the libraries", () => {
  const file = "packaging/node/Dockerfile";
  assert.deepEqual(lines(file, "RUN"), [], "the image only copies");
  const bases = lines(file, "FROM");
  assert.deepEqual(bases.map((line) => /^FROM gcr\.io\/distroless\/([\w-]+):nonroot@sha256:[0-9a-f]{64}( AS node)?$/.exec(line)?.[1]), ["nodejs26-debian13", "base-nossl-debian13"]);
  const copied = lines(file, "COPY").filter((line) => line.startsWith("COPY --from=node ")).join("\n");
  for (const lib of ["libstdc++.so.6", "libgcc_s.so.1", "libatomic.so.1"]) assert.ok(copied.includes(lib), lib);
  const same = "ARG|USER|HEALTHCHECK|ENTRYPOINT|ENV|VOLUME|EXPOSE|CMD|WORKDIR";
  assert.deepEqual(lines(file, same), lines("Dockerfile", same));
  assert.ok(lines("Dockerfile", "COPY").every((line) => lines(file, "COPY").includes(line)));
});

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
  for (const { with: { args } } of runs) assert.match(args, /^release --config \.goreleaser\.node\.yaml --snapshot --clean --skip=sign(,|$)/);
});

test("the dry run builds every target on its own system, twice, with the dashboard built before", () => {
  const { build, package: packaged, rebuild } = jobs;
  const { matrix } = build.strategy as { matrix: { os: string[]; copy: string[] } };
  // The systems CI's server job tests, one a target.
  assert.deepEqual(matrix, { os: (readWorkflow("ci.yml").jobs.server.strategy as { matrix: { os: string[] } }).matrix.os, copy: ["first", "second"] });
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
  for (const want of [".goreleaser.node.yaml", ".github/workflows/release-node.yml", ".github/actions/build-node/**", "packaging/**", "server/build.mjs", "server/node-runtime.json", "server/package.json", "tools/ts/release/**", "install.sh", "install.ps1", "scripts/**"]) {
    assert.ok(paths.includes(want), want);
  }
});

// Until the cutover (#325).
test("a tag still releases the Go build", () => {
  const release = readWorkflow("release.yml");
  for (const job of Object.values(release.jobs)) for (const { with: { args } } of stepsUsing(job, goreleaser)) assert.doesNotMatch(args, /--config|-f /);
  assert.doesNotMatch(read(".github/workflows/release.yml"), /goreleaser\.node|build-node/);
});
