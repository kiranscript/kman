// Setting kman up on its first start: with a master key from outside, as in a container, or with one it makes.
import fs from "node:fs";
import path from "node:path";
import { newId } from "../store/ids.ts";
import { createDataKey } from "../store/datakeys.ts";
import { databaseFile, Store } from "../store/store.ts";
import { errorText, quote } from "../token/text.ts";
import { encodeMasterKey, fileSource, newMasterKey, type KeySource } from "../vault/keysource.ts";
import { passphraseSource, sealMasterKey } from "../vault/passphrase.ts";
import { Vault } from "../vault/vault.ts";
import { checkConfig, configFile, configText, fullConfig, keyFileVariable, type Config, type FirstConfig } from "./config.ts";
import { keySource } from "./keysource.ts";
import { defaultDirs, isInside } from "./paths.ts";
import type { Env, Sys } from "./sys.ts";

export const keyInDataDir = "the master key file is inside the data directory, so anything that copies the data directory copies the key that decrypts it";

export const hasOutsideKey = (env: Env) => Boolean(env[keyFileVariable] || env["KMAN_MASTER_KEY"] || env["CREDENTIALS_DIRECTORY"]);

export type Asked = {
  passphrase?: (prompt: string) => Promise<Uint8Array>; // seal the new master key with a passphrase, which this asks for
  demo?: { dataDir: string; proxyListen: string; adminListen: string; trustedProxies: string[] };
};

// Writes a new install, or nothing. It never overwrites one. Unless a master key is given from outside, it makes one.
export async function initialize(configDir: string, sys: Sys, { passphrase, demo }: Asked = {}): Promise<void> {
  configDir = path.resolve(configDir);
  const dataDir = path.resolve(demo ? demo.dataDir : chooseDataDir(configDir, sys.env));
  const configPath = path.join(configDir, configFile);
  if (fs.existsSync(configPath)) throw new Error(`${configPath} already exists: this install is set up, so run kman serve`);
  if (fs.existsSync(path.join(dataDir, databaseFile))) throw new Error(`${dataDir} already holds a kman database: init never overwrites one`);
  const first: FirstConfig = demo
    ? {
        data_dir: dataDir,
        key_source: "file",
        master_key_file: path.join(configDir, "master.key"),
        proxy_listen: demo.proxyListen,
        admin_listen: demo.adminListen,
        allow_plain_http: false,
        trusted_proxies: demo.trustedProxies,
      }
    : chooseConfig(configDir, dataDir, passphrase !== undefined, sys.env);
  const makesKey = demo !== undefined || passphrase !== undefined || !hasOutsideKey(sys.env);
  if (!demo && makesKey && inContainer(sys.env)) {
    sys.stderr.write(`kman: this looks like a container, and no master key was given (key source ${first.key_source}).\n\n${dockerSteps}`);
    throw new Error("this looks like a container, and no external master key was given");
  }
  // What kman serve would refuse later is refused now, before anything is written.
  const config = fullConfig(first);
  checkConfig(config);
  const effectiveKeyPath =
    config.master_key_file !== ""
      ? config.master_key_file
      : config.key_source === "systemd-creds" && sys.env["CREDENTIALS_DIRECTORY"]
        ? path.join(sys.env["CREDENTIALS_DIRECTORY"], "master.key")
        : "";
  if (effectiveKeyPath !== "" && isInside(dataDir, effectiveKeyPath)) {
    throw new Error(`${effectiveKeyPath}: ${keyInDataDir}; pick a data directory apart from ${configDir}`);
  }

  const created: string[] = []; // oldest first
  try {
    makeDir(configDir, created);
    const source = makesKey ? await makeKey(config, created, passphrase) : keySource(config, sys.env, sys.stderr);
    const { vault, wrapped } = await Vault.create(source, newId("dek_"));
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
    writeNew(configPath, configText(first));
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

// Makes the master key and writes it to its file, sealed when there is a passphrase. It may be the only copy there is.
async function makeKey({ master_key_file: file }: Config, created: string[], ask?: Asked["passphrase"]): Promise<KeySource> {
  const passphrase = ask && (await newPassphrase(ask));
  const mk = newMasterKey();
  const text = passphrase ? sealMasterKey(mk, passphrase) : encodeMasterKey(mk);
  mk.fill(0);
  try {
    writeNew(file, text);
    created.push(file);
  } catch (err) {
    passphrase?.fill(0);
    throw err;
  } finally {
    text.fill(0);
  }
  return passphrase ? passphraseSource(file, () => Promise.resolve(passphrase)) : fileSource(file); // it wipes the passphrase
}

async function newPassphrase(ask: NonNullable<Asked["passphrase"]>): Promise<Uint8Array> {
  const read = async (prompt: string) => {
    try {
      return await ask(prompt);
    } catch (err) {
      throw new Error(`read the passphrase: ${errorText(err)}`, { cause: err });
    }
  };
  const first = await read("Passphrase for the master key: ");
  if (first.length === 0) throw new Error("the passphrase is empty");
  let again: Uint8Array = new Uint8Array(0);
  let same = false;
  try {
    again = await read("The same passphrase again: ");
    same = Buffer.compare(first, again) === 0;
    if (!same) throw new Error("the two passphrases differ");
    return first;
  } finally {
    again.fill(0);
    if (!same) first.fill(0);
  }
}

// Writes a file that must not be there yet, or nothing.
function writeNew(file: string, data: string | Uint8Array): void {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw err;
  }
  fs.closeSync(fd);
}

// Whether kman runs in a container. Docker and Podman leave a file, systemd-nspawn and Podman set $container, and
// Kubernetes sets a variable of its own.
const inContainer = (env: Env) => Boolean(env["container"] || env["KUBERNETES_SERVICE_HOST"]) || ["/.dockerenv", "/run/.containerenv"].some((file) => fs.existsSync(file));

const dockerSteps = `In a container the data directory is the volume, so the master key has to come from outside it:

  1. docker run --rm ghcr.io/kiranscript/kman keygen > master.key
  2. Mount master.key as a secret and set KMAN_MASTER_KEY_FILE to where it is mounted
     (the Compose example does both).
  3. docker compose up -d
  4. Check docker compose logs kman for the first-run dashboard setup URL.
`;

function chooseDataDir(configDir: string, env: Env): string {
  if (env["KMAN_DATA_DIR"]) return env["KMAN_DATA_DIR"];
  if (env["CREDENTIALS_DIRECTORY"] && env["STATE_DIRECTORY"]) return env["STATE_DIRECTORY"];
  try {
    return defaultDirs(env).data;
  } catch {
    return path.join(path.dirname(configDir), "kman-data");
  }
}

function chooseConfig(configDir: string, dataDir: string, sealed: boolean, env: Env): FirstConfig {
  const keyFile = env[keyFileVariable];
  const [source, file]: [FirstConfig["key_source"], string] = sealed
    ? ["passphrase", path.join(configDir, "master.key.sealed")]
    : keyFile
      ? ["file", path.resolve(keyFile)]
      : env["KMAN_MASTER_KEY"]
        ? ["env", ""]
        : env["CREDENTIALS_DIRECTORY"]
          ? ["systemd-creds", ""]
          : ["file", path.join(configDir, "master.key")];
  const plain = env["KMAN_ALLOW_PLAIN_HTTP"] ?? "";
  if (!/^(|1|t|T|true|TRUE|True|0|f|F|false|FALSE|False)$/.test(plain)) throw new Error(`$KMAN_ALLOW_PLAIN_HTTP=${quote(plain)} is not true or false`);
  return {
    data_dir: dataDir,
    key_source: source,
    master_key_file: file,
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
