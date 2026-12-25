// Setting kman up on its first kman serve, as in a container or a service, with a master key from outside.
import fs from "node:fs";
import path from "node:path";
import { newId } from "../store/ids.ts";
import { createDataKey } from "../store/datakeys.ts";
import { databaseFile, Store } from "../store/store.ts";
import { errorText, quote } from "../token/text.ts";
import { Vault } from "../vault/vault.ts";
import { checkConfig, configFile, configText, fullConfig, keyFileVariable, type FirstConfig } from "./config.ts";
import { keySource } from "./keysource.ts";
import { defaultDirs, isInside } from "./paths.ts";
import type { Env, Sys } from "./sys.ts";

export const keyInDataDir = "the master key file is inside the data directory, so anything that copies the data directory copies the key that decrypts it";

export const hasOutsideKey = (env: Env) => Boolean(env[keyFileVariable] || env["KMAN_MASTER_KEY"] || env["CREDENTIALS_DIRECTORY"]);

// Writes a new install, or nothing. It never overwrites one.
export async function initialize(configDir: string, sys: Sys): Promise<void> {
  configDir = path.resolve(configDir);
  const dataDir = path.resolve(chooseDataDir(configDir, sys.env));
  const configPath = path.join(configDir, configFile);
  if (fs.existsSync(configPath)) throw new Error(`${configPath} already exists: this install is set up, so run kman serve`);
  if (fs.existsSync(path.join(dataDir, databaseFile))) throw new Error(`${dataDir} already holds a kman database: init never overwrites one`);
  const first = chooseConfig(dataDir, sys.env);
  // What kman serve would refuse later is refused now, before anything is written.
  const config = fullConfig(first);
  checkConfig(config);
  if (config.master_key_file !== "" && isInside(dataDir, config.master_key_file)) {
    throw new Error(`${config.master_key_file}: ${keyInDataDir}; pick a data directory apart from ${configDir}`);
  }

  const created: string[] = []; // oldest first
  try {
    makeDir(configDir, created);
    const { vault, wrapped } = await Vault.create(keySource(config, sys.env, sys.stderr), newId("dek_"));
    vault.close(); // kman serve unlocks the data key again
    if (!fs.existsSync(dataDir)) created.push(dataDir);
    created.push(...["", "-wal", "-shm"].map((suffix) => path.join(dataDir, databaseFile + suffix)));
    const now = sys.now();
    const store = Store.open(dataDir, now);
    try {
      store.do((tx) => createDataKey(tx, wrapped, now));
    } finally {
      store.close();
    }
    fs.writeFileSync(configPath, configText(first), { flag: "wx", mode: 0o600, flush: true });
  } catch (err) {
    for (const made of created.reverse()) {
      try {
        if (fs.statSync(made).isDirectory()) fs.rmdirSync(made);
        else fs.unlinkSync(made);
      } catch {
        // It was not made, or holds something of somebody else's.
      }
    }
    throw new Error(errorText(err), { cause: err });
  }
}

function chooseDataDir(configDir: string, env: Env): string {
  if (env["KMAN_DATA_DIR"]) return env["KMAN_DATA_DIR"];
  if (env["CREDENTIALS_DIRECTORY"] && env["STATE_DIRECTORY"]) return env["STATE_DIRECTORY"];
  try {
    return defaultDirs(env).data;
  } catch {
    return path.join(path.dirname(configDir), "kman-data");
  }
}

function chooseConfig(dataDir: string, env: Env): FirstConfig {
  const keyFile = env[keyFileVariable];
  const plain = env["KMAN_ALLOW_PLAIN_HTTP"] ?? "";
  if (!/^(|1|t|T|true|TRUE|True|0|f|F|false|FALSE|False)$/.test(plain)) throw new Error(`$KMAN_ALLOW_PLAIN_HTTP=${quote(plain)} is not true or false`);
  return {
    data_dir: dataDir,
    key_source: keyFile ? "file" : env["KMAN_MASTER_KEY"] ? "env" : "systemd-creds",
    master_key_file: keyFile ? path.resolve(keyFile) : "",
    proxy_listen: env["KMAN_PROXY_LISTEN"] || "127.0.0.1:8080",
    admin_listen: env["KMAN_ADMIN_LISTEN"] || "127.0.0.1:8081",
    allow_plain_http: /^[1tT]/.test(plain),
  };
}

function makeDir(dir: string, created: string[]): void {
  if (fs.existsSync(dir)) return;
  makeDir(path.dirname(dir), created);
  fs.mkdirSync(dir, { mode: 0o700 });
  created.push(dir);
}
