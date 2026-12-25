import { envSource, fileSource, systemdSource, type KeySource } from "../vault/keysource.ts";
import { passphraseSource } from "../vault/passphrase.ts";
import type { Config } from "./config.ts";
import { promptPassphrase } from "./prompt.ts";
import type { Env, Output } from "./sys.ts";

// The key source kman.yaml names.
export function keySource({ key_source: source, master_key_file: file }: Config, env: Env, stderr: Output): KeySource {
  switch (source) {
    case "file":
      return fileSource(file);
    case "systemd-creds":
      return systemdSource(env);
    case "passphrase":
      return passphraseSource(file, () => promptPassphrase(`kman: passphrase for ${file}: `, stderr));
    default:
      return envSource(env, (line) => stderr.write(line));
  }
}
