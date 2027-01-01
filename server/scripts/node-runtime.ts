// The Node executables kman is built from: node-runtime.json names the SHA-256 of the one nodejs.org released for each
// target, and build.mjs takes no other. This finds those hashes from a release's archives, which it checks against the
// checksums that a Node releaser signed. Run by itself, it checks the pinned ones. It needs gpgv, tar and xz.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Runtime = { version: string; sha256: Record<string, string> };

export const runtimeFile = path.join(import.meta.dirname, "..", "node-runtime.json");
export const readRuntime = () => JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as Runtime;

// The primary keys of Node's releasers, as https://github.com/nodejs/node#release-keys lists them. A release signed by
// somebody new stops here, until their key is checked there and added.
const releasers = [
  "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356", // Antoine du Hamel
  "DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7", // Juan José Arboleda
  "F97B429D4DB00B9643F6A4C645D265CD0412B8B5", // Marco Ippolito
  "890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4", // Rafael Gonzaga
  "C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C", // Richard Lau
  "108F52B48DB57BB0CC439B2997B01419BD92F80A", // Ruy Adorno
  "655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD", // Stewart X Addison
  "A363A499291CBBC940DD62E41F10027AF002F8B0", // Ulises Gascón
];
const keyring = "https://github.com/nodejs/release-keys/raw/refs/heads/main/gpg-only-active-keys/pubring.kbx";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// The primary key behind gpgv's good signature, or undefined.
export function signer(status: string): string | undefined {
  const valid = status.split("\n").filter((line) => line.startsWith("[GNUPG:] VALIDSIG "));
  return valid.length === 1 ? valid[0].trim().split(" ").at(-1) : undefined;
}

// A release's checksums by file name, once a known releaser is seen to have signed them.
async function signedChecksums(version: string, dir: string): Promise<Map<string, string>> {
  const [signed, keys, plain] = ["SHASUMS256.txt.asc", "keys.kbx", "SHASUMS256.txt"].map((name) => path.join(dir, name));
  fs.writeFileSync(signed, await download(`https://nodejs.org/dist/v${version}/SHASUMS256.txt.asc`));
  fs.writeFileSync(keys, await download(keyring));
  const { status, stdout, stderr, error } = spawnSync("gpgv", ["--status-fd", "1", "--keyring", keys, "--output", plain, signed], { encoding: "utf8" });
  if (error) throw error;
  const by = signer(stdout);
  if (status !== 0 || by === undefined || !releasers.includes(by)) throw new Error(`no known releaser signed the checksums of Node ${version} (${by ?? "no valid signature"}):\n${stderr}`);
  return new Map(fs.readFileSync(plain, "utf8").trim().split("\n").map((line) => line.split(/\s+/)).map(([sum, name]) => [name, sum]));
}

// The hash of each target's node executable. Windows' is a file of the release itself; the others are in archives.
export async function runtimeOf(version: string): Promise<Runtime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-runtime-"));
  try {
    const sums = await signedChecksums(version, dir);
    const signed = (name: string): string => {
      const sum = sums.get(name);
      if (!sum) throw new Error(`the checksums of Node ${version} do not list ${name}`);
      return sum;
    };
    const unpacked = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"].map(async (target): Promise<[string, string]> => {
      const name = `node-v${version}-${target}`;
      const archive = await download(`https://nodejs.org/dist/v${version}/${name}.tar.xz`);
      if (sha256(archive) !== signed(`${name}.tar.xz`)) throw new Error(`${name}.tar.xz does not have its signed checksum`);
      const node = execFileSync("tar", ["-xJO", `${name}/bin/node`], { input: archive, maxBuffer: 1 << 30 });
      return [target, sha256(node)];
    });
    const windows = ["win32-arm64", "win32-x64"].map((target): [string, string] => [target, signed(`${target.replace("32", "")}/node.exe`)]);
    return { version, sha256: Object.fromEntries([...(await Promise.all(unpacked)), ...windows]) };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

if (import.meta.main) {
  const pinned = readRuntime();
  const released = await runtimeOf(pinned.version);
  const wrong = Object.keys(released.sha256).filter((target) => released.sha256[target] !== pinned.sha256[target]);
  if (wrong.length > 0) throw new Error(`node-runtime.json is not what Node ${pinned.version} released for ${wrong.join(", ")}`);
  console.log(`node-runtime.json names the executables of Node ${pinned.version}, as its releaser signed them.`);
}
