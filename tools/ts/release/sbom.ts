// The SBOM of a kman made from the Node build, as SPDX 2.3: Node itself, the libraries inside it, and the npm packages of
// the server and the dashboard. No scanner finds these in the executable, so they come from what the build recorded
// (contents.json, by server/build.mjs). The same release always gives the same file.
//
//   node sbom.ts --contents contents.json --out <file> --version 1.2.3 --commit <sha> --date <ISO time> [--archive <file>]
//
// With --archive it describes that archive, and otherwise the executable alone, for the packages and the image.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

export type Contents = { target: string; node: Record<string, string>; packages: { name: string; version: string; license: string; in: string }[] };
export type Release = { version: string; commit: string; date: string; archive?: { name: string; sha256: string } };

const repository = "https://github.com/kiranscript/kman";
// Of the libraries, those that vulnerability databases know best by this name.
const known: Record<string, string> = { openssl: "openssl:openssl", sqlite: "sqlite:sqlite" };

const purl = (locator: string) => ({ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: locator });
const cpe = (product: string, version: string) => ({ referenceCategory: "SECURITY", referenceType: "cpe23Type", referenceLocator: `cpe:2.3:a:${product}:${version}:*:*:*:*:*:*:*` });

export function spdx({ target, node, packages }: Contents, { version, commit, date, archive }: Release) {
  const nothingSaid = { filesAnalyzed: false, licenseConcluded: "NOASSERTION", copyrightText: "NOASSERTION" };
  const kman = {
    SPDXID: "SPDXRef-kman",
    name: "kman",
    versionInfo: `v${version}`,
    supplier: "Organization: kman",
    downloadLocation: `git+${repository}@${commit}`,
    ...nothingSaid,
    licenseDeclared: "Apache-2.0",
    primaryPackagePurpose: "APPLICATION",
    externalRefs: [purl(`pkg:github/kiranscript/kman@v${version}`)],
  };
  const runtime = {
    SPDXID: "SPDXRef-node",
    name: "node",
    versionInfo: node["node"],
    supplier: "Organization: Node.js",
    downloadLocation: `https://nodejs.org/dist/v${node["node"]}/`,
    comment: `The Node.js runtime for ${target}, which kman's executable is made from.`,
    ...nothingSaid,
    licenseDeclared: "MIT",
    externalRefs: [cpe("nodejs:node.js", node["node"]), purl(`pkg:generic/node@${node["node"]}`)],
  };
  // The first is Node's, and these are numbers of its interfaces.
  const libraries = Object.entries(node).filter(([name, of]) => of !== "" && !["node", "modules", "napi"].includes(name));
  const inside = libraries.map(([name, of]) => ({
    SPDXID: `SPDXRef-node-${name}`,
    name,
    versionInfo: of,
    downloadLocation: "NOASSERTION",
    ...nothingSaid,
    licenseDeclared: "NOASSERTION",
    externalRefs: [...(known[name] ? [cpe(known[name], of)] : []), purl(`pkg:generic/${name}@${of}`)],
  }));
  const npm = packages.map((one, i) => ({
    SPDXID: `SPDXRef-npm-${i + 1}`,
    name: one.name,
    versionInfo: one.version,
    downloadLocation: `https://registry.npmjs.org/${one.name}/-/${one.name.split("/").at(-1)}-${one.version}.tgz`,
    comment: `Bundled in ${one.in}.`,
    ...nothingSaid,
    licenseDeclared: one.license,
    externalRefs: [purl(`pkg:npm/${one.name.replace("@", "%40")}@${one.version}`)],
  }));
  const file = archive && {
    SPDXID: "SPDXRef-archive",
    name: archive.name,
    versionInfo: `v${version}`,
    supplier: "Organization: kman",
    downloadLocation: `${repository}/releases/download/v${version}/${archive.name}`,
    ...nothingSaid,
    licenseDeclared: "Apache-2.0",
    primaryPackagePurpose: "ARCHIVE",
    checksums: [{ algorithm: "SHA256", checksumValue: archive.sha256 }],
  };
  const relation = (from: string, relationshipType: string, to: string) => ({ spdxElementId: from, relationshipType, relatedSpdxElement: to });
  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: archive?.name ?? `kman ${target}`,
    documentNamespace: `${repository}/spdx/v${version}/${archive ? `${archive.name}-${archive.sha256}` : `${target}-${commit}`}`,
    creationInfo: { created: new Date(date).toISOString().replace(/\.\d+Z$/, "Z"), creators: ["Organization: kman", "Tool: kman-tools-ts-release-sbom"] },
    packages: [...(file ? [file] : []), kman, runtime, ...inside, ...npm],
    relationships: [
      relation("SPDXRef-DOCUMENT", "DESCRIBES", file ? file.SPDXID : kman.SPDXID),
      ...(file ? [relation(file.SPDXID, "CONTAINS", kman.SPDXID)] : []),
      ...[runtime, ...npm].map((one) => relation(kman.SPDXID, "CONTAINS", one.SPDXID)),
      ...inside.map((one) => relation(runtime.SPDXID, "CONTAINS", one.SPDXID)),
    ],
  };
}

if (import.meta.main) {
  const text = { type: "string" } as const;
  const { contents, out, version, commit, date, archive } = parseArgs({ options: { contents: text, out: text, version: text, commit: text, date: text, archive: text } }).values;
  if (!contents || !out || !version || !commit || !date) throw new Error("sbom.ts needs --contents, --out, --version, --commit and --date");
  const described = archive && { name: path.basename(archive), sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex") };
  const document = spdx(JSON.parse(fs.readFileSync(contents, "utf8")) as Contents, { version, commit, date, ...(described && { archive: described }) });
  fs.writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`);
}
