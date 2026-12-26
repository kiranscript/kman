// Makes a cosign and a gh that check a dry run's signatures (rehearse.ts): the real programs, told which authority the dry
// run made up. Everything else they check is what the caller asks, as for a release.
//
//   node verifiers.ts <trusted_root.json> <folder> [cosign] [gh]
//
// It writes those of the two that are named, for the folder to go first in PATH.
import fs from "node:fs";
import path from "node:path";

const windows = process.platform === "win32";

function find(name: string): string {
  const folders = (process.env.PATH ?? "").split(path.delimiter);
  const found = folders.map((dir) => path.join(dir, windows ? `${name}.exe` : name)).find((file) => fs.existsSync(file));
  if (!found) throw new Error(`${name} is not in PATH`);
  return found;
}

const [root, folder, ...names] = process.argv.slice(2);
if (!root || !folder || names.length === 0) throw new Error("usage: verifiers.ts <trusted_root.json> <folder> [cosign] [gh]");
const trusted = path.resolve(root);
// A certificate of the public authority also proves that it is in a log of certificates. The dry run has no such log.
const extra: Record<string, { when: string; args: string }> = {
  cosign: { when: "verify-blob", args: `--insecure-ignore-sct --trusted-root "${trusted}"` },
  gh: { when: "attestation", args: `--custom-trusted-root "${trusted}"` },
};
fs.mkdirSync(folder, { recursive: true });
for (const name of names) {
  const { when, args } = extra[name];
  const real = find(name);
  // install.sh and install.ps1 ask gh for its help first, to see that it can do this.
  if (windows) fs.writeFileSync(path.join(folder, `${name}.cmd`), `@echo off\r\nif not "%~1"=="${when}" goto plain\r\nif "%~3"=="--help" goto plain\r\n"${real}" %* ${args}\r\nexit /b %ERRORLEVEL%\r\n:plain\r\n"${real}" %*\r\n`);
  else fs.writeFileSync(path.join(folder, name), `#!/bin/sh\nif [ "$1" = ${when} ] && [ "\${3:-}" != --help ]; then exec "${real}" "$@" ${args}; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });
}
