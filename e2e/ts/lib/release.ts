// A fake GitHub release of the kman under test, for the installers to download, and
// what else their tests share.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { kman } from "./kman.ts";
import { serveHTTP } from "./servers.ts";
import type { T } from "./suite.ts";

/** The signing identity of SPEC §15, which an installer must pin exactly: this, then the tag. */
export const identityPrefix = "https://github.com/kiranscript/kman/.github/workflows/release.yml@refs/tags/";
export const issuer = "https://token.actions.githubusercontent.com";

export interface Release {
  tag: string;
  /** The archive's name. */
  archive: string;
  /** Every file of the release, by name. A test may change them. */
  files: Map<string, Buffer>;
}

/** The stand-ins for the programs that verify a signature. A machine's own never take part. */
export interface Verifiers {
  /** cosign's exit code. */
  cosign?: number;
  /** Whether gh has the attestation command, which then verifies everything. */
  gh?: "attestation" | "too old";
}

/** Checks that text holds every part. */
export function wantAll(text: string, parts: string[]): void {
  for (const part of parts) assert.ok(text.includes(part), `there is no ${JSON.stringify(part)} in:\n${text}`);
}

/** This machine's processor, as releases name it. */
const arch = process.arch === "x64" ? "amd64" : process.arch;

/** A release for this machine, as install.sh expects one. */
export async function unixRelease(tag: string): Promise<Release> {
  return release(tag, `${process.platform}_${arch}.tar.gz`, await once(kman, async () => tarGz("kman", await readFile(kman))));
}

/** A release for Windows holding this kman.exe, as install.ps1 expects one. */
export async function windowsRelease(tag: string, exe: string, arch = "amd64"): Promise<Release> {
  return release(tag, `windows_${arch}.zip`, await once(exe, async () => zip("kman.exe", await readFile(exe))));
}

function release(tag: string, platform: string, data: Buffer): Release {
  const version = tag.slice(1);
  const archive = `kman_${version}_${platform}`;
  const bundle = Buffer.from(`{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}\n`);
  const files = new Map([
    [archive, data],
    ["checksums.txt", Buffer.from(`${createHash("sha256").update(data).digest("hex")}  ${archive}\n`)],
    ["checksums.txt.sigstore.json", bundle],
    [`kman_${version}.intoto.jsonl`, bundle],
  ]);
  return { tag, archive, files };
}

/** Serves a release the way github.com/kiranscript/kman/releases does, and returns the address to use for that. */
export async function serveRelease(t: T, { tag, files }: Release): Promise<string> {
  const { url } = await serveHTTP(t, (req, res) => {
    const file = req.uri.startsWith(`/releases/download/${tag}/`) ? files.get(req.uri.split("/").at(-1)!) : undefined;
    if (req.uri === "/releases/latest") res.writeHead(302, { Location: `/releases/tag/${tag}` }).end();
    else if (req.uri.startsWith("/releases/tag/")) res.end("release page\n");
    else if (file) res.end(file);
    else res.writeHead(404).end("not found\n");
  });
  return `${url}/releases`;
}

const packed = new Map<string, Promise<Buffer>>();

/** Packs a program once: every test of a file uses the same archive. */
function once(program: string, pack: () => Promise<Buffer>): Promise<Buffer> {
  const archive = packed.get(program) ?? pack();
  packed.set(program, archive);
  return archive;
}

/** A .tar.gz of one executable file. */
function tarGz(name: string, data: Buffer): Buffer {
  const header = Buffer.alloc(512);
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;
  header.write(name, 0);
  header.write(octal(0o755, 8), 100);
  header.write(octal(0, 8), 108); // uid
  header.write(octal(0, 8), 116); // gid
  header.write(octal(data.length, 12), 124);
  header.write(octal(0, 12), 136); // mtime
  header.write(" ".repeat(8), 148); // the checksum, counted as spaces
  header.write("0", 156); // a regular file
  header.write("ustar\x0000", 257);
  header.write(`${octal(header.reduce((sum, byte) => sum + byte, 0), 7)} `, 148);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return gzipSync(Buffer.concat([header, data, padding, Buffer.alloc(1024)]), { level: 1 });
}

/** A .zip of one file. */
function zip(name: string, data: Buffer): Buffer {
  const deflated = deflateRawSync(data, { level: 1 });
  // What the file's own header and the directory at the end both say of it.
  const about = Buffer.alloc(26);
  about.writeUInt16LE(20, 0); // the version of the format it needs
  about.writeUInt16LE(8, 4); // deflate
  about.writeUInt16LE(0x21, 8); // 1980-01-01
  about.writeUInt32LE(crc32(data), 10);
  about.writeUInt32LE(deflated.length, 14);
  about.writeUInt32LE(data.length, 18);
  about.writeUInt16LE(name.length, 22);
  const file = Buffer.concat([Buffer.from("PK\x03\x04"), about, Buffer.from(name), deflated]);
  // The comment's length, the disk, the attributes and the file's offset are all 0.
  const directory = Buffer.concat([Buffer.from("PK\x01\x02\x14\x00"), about, Buffer.alloc(14), Buffer.from(name)]);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(file.length, 16);
  return Buffer.concat([file, directory, end]);
}
