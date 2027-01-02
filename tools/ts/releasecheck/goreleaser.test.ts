import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTargets, type Goreleaser, only, readGoreleaser } from "./goreleaser.ts";
import { read, readJob, slug, stepsUsing, targets } from "./repo.ts";

test("the build packages the six release targets", () => {
  const config = readGoreleaser();
  assert.deepEqual(buildTargets(config), targets);
  const build = only(config.builds, "builds");
  assert.equal(build.tool, "packaging/node/prebuilt.sh");
  assert.equal(build.no_main_check, true);
});

// What each file of an archive says about itself doesn't depend on the machine or the time of the build.
test("the build is reproducible", () => {
  const config = readGoreleaser();
  assert.equal(only(config.builds, "builds").mod_timestamp, "{{ .CommitTimestamp }}");
  const fixed = { owner: "root", group: "root", mtime: "{{ .CommitDate }}" };
  for (const archive of config.archives) {
    assert.deepEqual(archive.builds_info, fixed);
    for (const file of archive.files) assert.deepEqual(file.info, fixed, file.src);
  }
});

// The executable embeds the price table, which comes from MIT-licensed datasets whose notices must travel with it, and
// bundles Node.js and npm dependencies whose licences travel in NOTICE-third-party.
test("every archive ships the price data and third-party notices", () => {
  const files = only(readGoreleaser().archives, "archive configs").files;
  assert.deepEqual(files.filter((file) => file.src === "internal/pricing/NOTICE").map((file) => file.dst), ["NOTICE-price-data"]);
  assert.deepEqual(files.filter((file) => file.dst === "NOTICE-third-party").map((file) => file.src), ["server/release/linux/amd64/NOTICE-third-party"]);
});

// Every archive the release attaches: one per target (zip on Windows) and the source.
function archiveNames(config: Goreleaser, version: string): string[] {
  const archive = only(config.archives, "archive configs");
  assert.equal(archive.name_template, "{{ .ProjectName }}_{{ .Version }}_{{ .Os }}_{{ .Arch }}", "install.sh and the verify docs depend on it");
  assert.deepEqual([config.source.enabled, config.source.name_template], [true, "{{ .ProjectName }}_{{ .Version }}"]);
  const names = buildTargets(config).map((target) => {
    const override = archive.format_overrides?.findLast((o) => target.startsWith(`${o.goos}_`));
    return `kman_${version}_${target}.${only(override?.formats ?? archive.formats, `formats for ${target}`)}`;
  });
  return [...names, `kman_${version}.tar.gz`];
}

test("one SPDX 23 SBOM per archive and for the source", () => {
  const config = readGoreleaser();
  const { sboms } = config;
  assert.deepEqual(sboms.map((sbom) => sbom.artifacts).sort(), ["archive", "source"]);
  for (const sbom of sboms) {
    assert.deepEqual(sbom.documents, ["{{ .ArtifactName }}.spdx.json"]);
    if (sbom.artifacts === "archive") {
      assert.equal(sbom.cmd, "node");
      assert.ok(sbom.args.includes("../tools/ts/release/sbom.ts"), sbom.args.join(" "));
    } else {
      assert.ok(sbom.args.includes("spdx-json@2.3=$document"), sbom.args.join(" "));
    }
  }
  const hooks = config.before?.hooks ?? [];
  for (const arch of ["amd64", "arm64"]) assert.ok(hooks.some((hook) => hook.includes(`linux/${arch}/kman.spdx.json`)), arch);
});

// Bound to that archive's digest.
test("the release attests every SBOM", () => {
  const attested = stepsUsing(readJob("release.yml", "release"), "actions/attest")
    .filter((step) => step.with["sbom-path"])
    .map((step) => [step.with["subject-path"], step.with["sbom-path"]]);
  const archives = archiveNames(readGoreleaser(), "${{ steps.version.outputs.version }}").map((name) => `dist/${name}`);
  assert.deepEqual(new Map(attested.map(([subject, sbom]) => [subject, sbom])), new Map(archives.map((name) => [name, `${name}.spdx.json`])));
});

// One keyless signature, on checksums.txt, as a Sigstore bundle.
test("cosign signs checksums once", () => {
  const { checksum, signs } = readGoreleaser();
  assert.deepEqual([checksum.name_template, checksum.algorithm], ["checksums.txt", "sha256"]);
  const sign = only(signs, "signs");
  assert.deepEqual([sign.cmd, sign.artifacts, sign.signature], ["cosign", "checksum", "${artifact}.sigstore.json"]);
  assert.ok(sign.args.includes("--bundle=${signature}"), sign.args.join(" "));
  assert.deepEqual(sign.args.filter((arg) => arg.startsWith("--key")), [], "signing is keyless");
});

test("the image", () => {
  const config = readGoreleaser();
  const image = only(config.dockers_v2, "images");
  assert.deepEqual(image.images, [`ghcr.io/${slug}`]);
  assert.deepEqual(image.platforms, ["linux/amd64", "linux/arm64"]);
  assert.deepEqual(image.tags.filter((tag) => tag.includes("latest")), ["{{ if not .Prerelease }}latest{{ end }}"], "latest is only on stable releases");
  assert.equal(config.docker_digest.name_template, "digests.txt", "release.yml reads it");
  const sign = only(config.docker_signs, "docker_signs");
  assert.ok(sign.cmd === "cosign" && sign.args.includes("${artifact}@${digest}"), "the image is signed by digest");
  const pushed = stepsUsing(readJob("release.yml", "release"), "actions/attest").some(
    (step) => step.with["push-to-registry"] === "true" && step.with["subject-name"] === "${{ env.IMAGE }}" && step.with["subject-digest"],
  );
  assert.ok(pushed, "the release job must attest the image digest and push the attestation to the registry");
});

// The release pushes a multi-arch index, so its annotations go on the index and on each manifest. A snapshot loads one
// image per platform into Docker, and buildx refuses index annotations on a single-platform export, so there they go on
// the manifest alone. GoReleaser templates annotation keys.
test("the image annotates the index only when it pushes one", () => {
  const scope = "{{ if .IsSnapshot }}manifest{{ else }}index,manifest{{ end }}:";
  const names = ["created", "revision", "source", "version"].map((name) => `${scope}org.opencontainers.image.${name}`);
  assert.deepEqual(Object.keys(only(readGoreleaser().dockers_v2, "images").annotations).sort(), names);
});

const dockerfile = (instruction: string): string[] =>
  read("Dockerfile").split("\n").map((line) => line.trim()).filter((line) => line.startsWith(`${instruction} `));

test("the dockerfile copies the released binary onto pinned distroless", () => {
  assert.deepEqual(dockerfile("RUN"), [], "the image only copies the released binary");
  assert.deepEqual(
    dockerfile("FROM").map((line) => /^FROM gcr\.io\/distroless\/([\w-]+):nonroot@sha256:[0-9a-f]{64}( AS node)?$/.exec(line)?.[1]),
    ["nodejs26-debian13", "base-nossl-debian13"],
  );
  const copied = dockerfile("COPY").filter((line) => line.startsWith("COPY --from=node ")).join("\n");
  for (const lib of ["libstdc++.so.6", "libgcc_s.so.1", "libatomic.so.1"]) assert.ok(copied.includes(lib), lib);
  assert.deepEqual(dockerfile("USER"), ["USER 65532:65532"]);
});

// #285: the image has no curl, so its HEALTHCHECK is kman's own, which asks the proxy listener's /kman/readyz.
test("the image checks its own readiness", () => {
  assert.ok(only(dockerfile("HEALTHCHECK"), "HEALTHCHECK lines").endsWith('CMD ["/usr/bin/kman", "healthcheck"]'));
});

// The draft is published only after the attestation bundle is attached.
test("the release is published after its attestation bundle", () => {
  const { release } = readGoreleaser();
  assert.deepEqual([release.draft, release.prerelease], [true, "auto"], "release.yml publishes the draft, and an -rc.N tag is a prerelease");
  const { run, env } = readJob("release.yml", "release").steps.at(-1)!;
  assert.ok(run.includes("kman_${VERSION}.intoto.jsonl"));
  const [upload, publish] = [run.indexOf("gh release upload"), run.indexOf("--draft=false")];
  assert.ok(upload >= 0 && upload < publish, "the bundle must be uploaded before the release is published");
  for (const id of ["attest-archives", "attest-image"]) assert.ok(env.BUNDLES?.includes(`steps.${id}.outputs.bundle-path`), `the intoto.jsonl must hold ${id}`);
});
