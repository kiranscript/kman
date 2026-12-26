import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { assertIncludes, read, runScript, slug, tempDir } from "./repo.ts";

const doc = `# Verify

\`\`\`sh
echo setup-is-not-run >> $LOG
\`\`\`

<!-- verify:begin -->

Check one:

\`\`\`sh
echo "one $TAG $V" >> $LOG
\`\`\`

Check two:

\`\`\`sh
echo two >> $LOG
\`\`\`

<!-- verify:end -->

\`\`\`sh
echo after >> $LOG
\`\`\`
`;

// The post-release job runs exactly the documented commands, so the docs cannot drift from what is checked.
test("verify release runs the documented commands", (t) => {
  const dir = tempDir(t);
  const log = path.join(dir, "log");
  fs.writeFileSync(path.join(dir, "verify.md"), doc);
  const ran = runScript(dir, "verify-release.sh", ["v1.2.3-rc.1", path.join(dir, "verify.md")], { LOG: log });
  assert.ok(ran.ok, ran.all);
  assert.equal(fs.readFileSync(log, "utf8"), "one v1.2.3-rc.1 1.2.3-rc.1\ntwo\n");
});

test("verify release fails when a command fails", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "verify.md"), doc.replace("echo two >> $LOG", "false\necho two >> $LOG"));
  assert.ok(!runScript(dir, "verify-release.sh", ["v1.2.3", path.join(dir, "verify.md")], { LOG: path.join(dir, "log") }).ok);
});

test("verify release fails without commands", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "verify.md"), "# Verify\n\n```sh\necho hi\n```\n");
  assert.ok(!runScript(dir, "verify-release.sh", ["v1.2.3", path.join(dir, "verify.md")]).ok);
});

// The documented commands check every channel against the exact identity.
test("the verify docs check every channel against the tag identity", () => {
  const block = read("docs/verify.md").split("<!-- verify:begin -->")[1]?.split("<!-- verify:end -->");
  assert.equal(block?.length, 2, "docs/verify.md has no verify:begin/end block");
  const identity = `https://github.com/${slug}/.github/workflows/release.yml@refs/tags/$TAG`;
  assertIncludes(
    block[0],
    [
      "cosign verify-blob checksums.txt",
      "--bundle checksums.txt.sigstore.json",
      `--certificate-identity "${identity}"`,
      "--certificate-oidc-issuer https://token.actions.githubusercontent.com",
      "sha256sum --ignore-missing -c checksums.txt",
      'gh attestation verify "kman_${V}_linux_amd64.tar.gz"',
      '--bundle "kman_${V}.intoto.jsonl"',
      "--predicate-type https://spdx.dev/Document/v2.3",
      `--cert-identity "${identity}"`,
      'gh release verify "$TAG"',
      `cosign verify "ghcr.io/${slug}:$V"`,
      `gh attestation verify "oci://ghcr.io/${slug}:$V"`,
    ],
    "the verify block",
  );
  assert.doesNotMatch(block[0], /identity-regex/, "pin the exact tag identity");
});

test("compare checksums passes only when every rebuilt file matches", (t) => {
  const dir = tempDir(t);
  const compare = (rebuilt: string) => {
    fs.writeFileSync(path.join(dir, "rebuilt"), rebuilt);
    return runScript(dir, "compare-checksums.sh", ["rebuilt", "published"]);
  };
  fs.writeFileSync(path.join(dir, "published"), "aaa  kman_1.0.0_linux_amd64.tar.gz\nbbb  kman_1.0.0_linux_amd64.tar.gz.spdx.json\nccc  kman_1.0.0.tar.gz\n");
  const same = compare("aaa  kman_1.0.0_linux_amd64.tar.gz\nccc  kman_1.0.0.tar.gz\n");
  assert.ok(same.ok, same.all);
  const differs = compare("aaa  kman_1.0.0_linux_amd64.tar.gz\nddd  kman_1.0.0.tar.gz\n");
  assert.ok(!differs.ok && differs.all.includes("kman_1.0.0.tar.gz"), differs.all);
  assert.ok(!compare("").ok, "an empty rebuild");
});
