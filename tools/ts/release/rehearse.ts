// Signs a dry run's files as release.yml signs a release's: checksums.txt by cosign's bundle, and the archives and their
// SBOMs by attestations. Only the authority is made up. It lives in this process, its keys are never written anywhere,
// and nothing is sent to anybody: no signature reaches Sigstore's public log, which a real one would stay in for good.
// Everybody else's cosign and gh refuse these signatures.
//
//   node rehearse.ts <dist> <tag> <out>
//
// It writes checksums.txt.sigstore.json and kman_<version>.intoto.jsonl into <dist>, and the authority's certificates into
// <out>/trusted_root.json. verifiers.ts makes a cosign and a gh that go by those, so that install.sh, install.ps1 and
// docs/verify.md run as they are, with every check.
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const slug = "kiranscript/kman";
const issuer = "https://token.actions.githubusercontent.com";

const sha256 = (data: Buffer | string): Buffer => createHash("sha256").update(data).digest();
const base64 = (data: Buffer | string): string => Buffer.from(data).toString("base64");

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const utf8 = (text: string): Buffer => der(0x0c, Buffer.from(text));
const time = (at: number): Buffer => der(0x18, Buffer.from(new Date(at).toISOString().replace(/[-:T]|\.\d+/g, ""))); // YYYYMMDDhhmmssZ
function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = rest.flatMap((n) => {
    const sevens = [n & 127];
    for (let left = n >> 7; left > 0; left >>= 7) sevens.unshift((left & 127) | 128);
    return sevens;
  });
  return der(0x06, Buffer.from([first * 40 + second, ...bytes]));
}
const extension = (id: string, value: Buffer, critical = false): Buffer => sequence(oid(id), ...(critical ? [der(0x01, Buffer.from([255]))] : []), der(0x04, value));

type Keys = { publicKey: KeyObject; privateKey: KeyObject };
const keys = (): Keys => generateKeyPairSync("ec", { namedCurve: "P-256" });
const spki = (key: KeyObject): Buffer => key.export({ type: "spki", format: "der" });
const signed = (data: Buffer | string, key: KeyObject): Buffer => sign("sha256", Buffer.from(data), key);

const hour = 3_600_000;
const now = Date.now();
const life = { start: new Date(now - hour).toISOString(), end: new Date(now + 24 * hour).toISOString() };
const authorityName = sequence(der(0x31, sequence(oid("2.5.4.10"), utf8("kman dry run"))), der(0x31, sequence(oid("2.5.4.3"), utf8("not a release"))));

function certificate(subject: Buffer, key: KeyObject, authority: KeyObject, extensions: Buffer[]): Buffer {
  const algorithm = sequence(oid("1.2.840.10045.4.3.2"));
  const serial = der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)]));
  const body = sequence(der(0xa0, der(0x02, Buffer.from([2]))), serial, algorithm, authorityName, sequence(time(now - hour), time(now + 24 * hour)), subject, spki(key), der(0xa3, sequence(...extensions)));
  return sequence(body, algorithm, der(0x03, Buffer.from([0]), signed(body, authority)));
}
const pem = (cert: Buffer): string => `-----BEGIN CERTIFICATE-----\n${base64(cert).replace(/.{64}(?=.)/g, "$&\n")}\n-----END CERTIFICATE-----\n`;

// JSON with its keys in order and no spaces, as the log signs it.
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

export type Rehearsal = { trustedRoot: string; signBlob: (data: Buffer) => string; attest: (subjects: Subject[], predicateType: string, predicate: unknown) => string };
export type Subject = { name: string; digest: { sha256: string } };

// An authority for one dry run of tag, and what it signs with the identity that release.yml has at that tag.
export function rehearsal(tag: string): Rehearsal {
  const [authority, log] = [keys(), keys()];
  const root = certificate(authorityName, authority.publicKey, authority.privateKey, [
    extension("2.5.29.19", sequence(der(0x01, Buffer.from([255]))), true),
    extension("2.5.29.15", der(0x03, Buffer.from([1, 0x06])), true), // signs certificates
    extension("2.5.29.14", der(0x04, sha256(spki(authority.publicKey)).subarray(0, 20))),
  ]);
  const workflow = `https://github.com/${slug}/.github/workflows/release.yml@refs/tags/${tag}`;
  // What Fulcio writes into a certificate for a GitHub workflow, as far as gh reads it.
  const claims: [number, string][] = [
    [8, issuer], [9, workflow], [11, "github-hosted"], [12, `https://github.com/${slug}`], [14, `refs/tags/${tag}`],
    [16, `https://github.com/${slug.split("/")[0]}`], [18, workflow], [20, "push"], [21, `https://github.com/${slug}/actions/runs/0/attempts/1`], [22, "public"],
  ];

  const signer = (): { cert: Buffer; key: KeyObject } => {
    const own = keys();
    const cert = certificate(sequence(), own.publicKey, authority.privateKey, [
      extension("2.5.29.15", der(0x03, Buffer.from([7, 0x80])), true), // signs data
      extension("2.5.29.37", sequence(oid("1.3.6.1.5.5.7.3.3"))), // code
      extension("2.5.29.35", sequence(der(0x80, sha256(spki(authority.publicKey)).subarray(0, 20)))),
      extension("2.5.29.17", sequence(der(0x86, Buffer.from(workflow))), true),
      extension("1.3.6.1.4.1.57264.1.1", Buffer.from(issuer)),
      ...claims.map(([n, text]) => extension(`1.3.6.1.4.1.57264.1.${n}`, utf8(text))),
    ]);
    return { cert, key: own.privateKey };
  };

  const logKey = sha256(spki(log.publicKey));
  // A log of this one entry, with the log's promise and its proof. cosign knows today's log by the number after its name.
  const logged = (kind: string, spec: unknown): object => {
    const body = Buffer.from(canonical({ apiVersion: "0.0.1", kind, spec }));
    const at = Math.floor(now / 1000);
    const promise = signed(canonical({ body: base64(body), integratedTime: at, logID: logKey.toString("hex"), logIndex: 0 }), log.privateKey);
    const top = sha256(Buffer.concat([Buffer.from([0]), body]));
    const note = `dry-run.invalid - 1\n1\n${base64(top)}\n`;
    return {
      logIndex: "0",
      logId: { keyId: base64(logKey) },
      kindVersion: { kind, version: "0.0.1" },
      integratedTime: String(at),
      inclusionPromise: { signedEntryTimestamp: base64(promise) },
      inclusionProof: {
        logIndex: "0",
        rootHash: base64(top),
        treeSize: "1",
        hashes: [],
        checkpoint: { envelope: `${note}\n— dry-run.invalid ${base64(Buffer.concat([logKey.subarray(0, 4), signed(note, log.privateKey)]))}\n` },
      },
      canonicalizedBody: base64(body),
    };
  };
  const bundle = (cert: Buffer, entry: object, content: object): string =>
    JSON.stringify({ mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", verificationMaterial: { certificate: { rawBytes: base64(cert) }, tlogEntries: [entry] }, ...content });

  const always = { start: life.start };
  const publicKey = { rawBytes: base64(spki(log.publicKey)), keyDetails: "PKIX_ECDSA_P256_SHA_256", validFor: always };
  return {
    trustedRoot: JSON.stringify({
      mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
      tlogs: [{ baseUrl: "https://dry-run.invalid", hashAlgorithm: "SHA2_256", publicKey, logId: { keyId: base64(logKey) } }],
      certificateAuthorities: [{ subject: { organization: "kman dry run", commonName: "not a release" }, uri: "https://dry-run.invalid", certChain: { certificates: [{ rawBytes: base64(root) }] }, validFor: always }],
    }),
    signBlob(data) {
      const { cert, key } = signer();
      const signature = signed(data, key);
      const entry = logged("hashedrekord", {
        data: { hash: { algorithm: "sha256", value: sha256(data).toString("hex") } },
        signature: { content: base64(signature), publicKey: { content: base64(pem(cert)) } },
      });
      return bundle(cert, entry, { messageSignature: { messageDigest: { algorithm: "SHA2_256", digest: base64(sha256(data)) }, signature: base64(signature) } });
    },
    attest(subject, predicateType, predicate) {
      const { cert, key } = signer();
      const payloadType = "application/vnd.in-toto+json";
      const payload = Buffer.from(JSON.stringify({ _type: "https://in-toto.io/Statement/v1", subject, predicateType, predicate }));
      const signature = base64(signed(Buffer.concat([Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${payload.length} `), payload]), key));
      const envelope = { payload: base64(payload), payloadType, signatures: [{ sig: signature }] };
      const entry = logged("dsse", {
        envelopeHash: { algorithm: "sha256", value: sha256(JSON.stringify(envelope)).toString("hex") },
        payloadHash: { algorithm: "sha256", value: sha256(payload).toString("hex") },
        signatures: [{ signature, verifier: base64(pem(cert)) }],
      });
      return bundle(cert, entry, { dsseEnvelope: envelope });
    },
  };
}

// Every file in checksums.txt, as an attestation names it.
export const subjectsOf = (checksums: string): Subject[] => checksums.trim().split("\n").map((line) => line.split(/\s+/)).map(([sum, name]) => ({ name, digest: { sha256: sum } }));

if (import.meta.main) {
  const [dist, tag, out] = process.argv.slice(2);
  if (!dist || !tag?.startsWith("v") || !out) throw new Error("usage: rehearse.ts <dist> <tag> <out>");
  const { trustedRoot, signBlob, attest } = rehearsal(tag);
  const checksums = fs.readFileSync(path.join(dist, "checksums.txt"));
  const subjects = subjectsOf(checksums.toString());
  fs.writeFileSync(path.join(dist, "checksums.txt.sigstore.json"), signBlob(checksums));
  const provenance = attest(subjects, "https://slsa.dev/provenance/v1", {
    buildDefinition: { buildType: "https://actions.github.io/buildtypes/workflow/v1", externalParameters: { workflow: { ref: `refs/tags/${tag}`, repository: `https://github.com/${slug}`, path: ".github/workflows/release.yml" } } },
    runDetails: { builder: { id: "https://dry-run.invalid/not-a-release" } },
  });
  const sboms = subjects.filter(({ name }) => /\.(tar\.gz|zip)$/.test(name));
  const attested = sboms.map((archive) => attest([archive], "https://spdx.dev/Document/v2.3", JSON.parse(fs.readFileSync(path.join(dist, `${archive.name}.spdx.json`), "utf8"))));
  fs.writeFileSync(path.join(dist, `kman_${tag.slice(1)}.intoto.jsonl`), `${[provenance, ...attested].join("\n")}\n`);

  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "trusted_root.json"), `${trustedRoot}\n`); // gh passes over a last line without its end
  console.log(`signed ${subjects.length} checksums and ${sboms.length} SBOMs for a dry run of ${tag}`);
}
