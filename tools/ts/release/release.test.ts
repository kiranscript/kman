import assert from "node:assert/strict";
import { createHash, createPublicKey, verify, X509Certificate } from "node:crypto";
import { test } from "node:test";
import { rehearsal, subjectsOf } from "./rehearse.ts";
import { type Contents, spdx } from "./sbom.ts";

const contents: Contents = {
  target: "linux-x64",
  node: { node: "26.15.1", modules: "147", napi: "10", openssl: "3.5.10", v8: "14.6", empty: "" },
  packages: [{ name: "yaml", version: "2.9.1", license: "ISC", in: "the server" }, { name: "@scope/ui", version: "1.0.0", license: "MIT", in: "the dashboard" }],
};
const release = { version: "1.2.3", commit: "abc", date: "2026-01-02T03:04:05Z", archive: { name: "kman_1.2.3_linux_amd64.tar.gz", sha256: "f".repeat(64) } };

test("an SBOM lists Node, its libraries and the npm packages", () => {
  const { packages, relationships, creationInfo } = spdx(contents, release);
  assert.deepEqual(packages.map((one) => [one.name, one.versionInfo]), [
    ["kman_1.2.3_linux_amd64.tar.gz", "v1.2.3"], ["kman", "v1.2.3"], ["node", "26.15.1"], ["openssl", "3.5.10"], ["v8", "14.6"], ["yaml", "2.9.1"], ["@scope/ui", "1.0.0"],
  ]);
  const refs = packages.flatMap((one) => ("externalRefs" in one ? one.externalRefs.map((ref) => ref.referenceLocator) : []));
  for (const want of ["cpe:2.3:a:nodejs:node.js:26.15.1:*:*:*:*:*:*:*", "cpe:2.3:a:openssl:openssl:3.5.10:*:*:*:*:*:*:*", "pkg:npm/%40scope/ui@1.0.0"]) assert.ok(refs.includes(want), want);
  // Every package hangs from another, and ids are unique.
  const ids = packages.map((one) => one.SPDXID);
  assert.deepEqual(relationships.map((one) => one.relatedSpdxElement).sort(), [...new Set(ids)].sort());
  assert.equal(creationInfo.created, release.date);
});

test("the same release always gives the same SBOM, and the executable has one without an archive", () => {
  assert.deepEqual(spdx(contents, release), spdx(contents, release));
  const { packages, relationships } = spdx(contents, { ...release, archive: undefined });
  assert.equal(packages[0].name, "kman");
  assert.deepEqual(relationships[0], { spdxElementId: "SPDXRef-DOCUMENT", relationshipType: "DESCRIBES", relatedSpdxElement: "SPDXRef-kman" });
});

type Bundle = { verificationMaterial: { certificate: { rawBytes: string } }; messageSignature: { signature: string }; dsseEnvelope: { payload: string; payloadType: string; signatures: { sig: string }[] } };

// That cosign and gh accept these, and refuse them for another tag or file, only the dry run can show.
test("a rehearsal signs as release.yml does at the tag, with an authority that is its own", () => {
  const { trustedRoot, signBlob, attest } = rehearsal("v1.2.3");
  const { certificateAuthorities } = JSON.parse(trustedRoot) as { certificateAuthorities: { certChain: { certificates: { rawBytes: string }[] } }[] };
  const root = new X509Certificate(Buffer.from(certificateAuthorities[0].certChain.certificates[0].rawBytes, "base64"));
  assert.match(root.subject, /kman dry run/);
  const certificateOf = (bundle: Bundle): X509Certificate => new X509Certificate(Buffer.from(bundle.verificationMaterial.certificate.rawBytes, "base64"));

  const checksums = Buffer.from(`${"a".repeat(64)}  kman_1.2.3_linux_amd64.tar.gz\n`);
  const blob = JSON.parse(signBlob(checksums)) as Bundle;
  const cert = certificateOf(blob);
  assert.ok(cert.verify(root.publicKey) && root.verify(root.publicKey));
  assert.equal(cert.subjectAltName, "URI:https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/v1.2.3");
  assert.ok(verify("sha256", checksums, createPublicKey(cert.publicKey.export({ type: "spki", format: "pem" })), Buffer.from(blob.messageSignature.signature, "base64")));

  const { dsseEnvelope } = JSON.parse(attest(subjectsOf(checksums.toString()), "https://slsa.dev/provenance/v1", {})) as Bundle;
  const statement = JSON.parse(Buffer.from(dsseEnvelope.payload, "base64").toString()) as { subject: unknown };
  assert.deepEqual(statement.subject, [{ name: "kman_1.2.3_linux_amd64.tar.gz", digest: { sha256: "a".repeat(64) } }]);

  const other = rehearsal("v1.2.3");
  assert.notEqual(createHash("sha256").update(other.trustedRoot).digest("hex"), createHash("sha256").update(trustedRoot).digest("hex"));
});
