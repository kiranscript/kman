// An install on disk, and the kman that serves it.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { mint, newKeyId } from "../src/token/token.ts";
import { fixture, fixtureKey, tempDir, write } from "./files.ts";
import { exe, Serving } from "./kman.ts";

export type Install = { dir: string; data: string; config: string; env: Record<string, string> };

// An install a release left behind, with its database, or a new one without.
export function install(t: TestContext, database?: string, settings = `key_source: file\nmaster_key_file: ${fixtureKey}\n`): Install {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  fs.mkdirSync(config, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  if (database) write(data, "kman.db", fixture(database));
  write(config, "kman.yaml", `data_dir: ${data}\n${settings}proxy_listen: 127.0.0.1:0\nadmin_listen: 127.0.0.1:0\n`);
  return { dir, data, config, env: { HOME: dir } };
}

export const serve = (t: TestContext, { config, env }: Install, mode: readonly string[] = [], file = exe) => new Serving(t, [...mode, "serve", "--config-dir", config], env, file);

// Where the fixture's openai upstream is to be, in place of the real one.
export type Place = { host: string; port: number; tls: boolean; serverName?: string };

// Points the openai upstream of an install with the v0.4.0 database at another place, and gives it a key for each policy.
// Returns the keys' secrets. The upstream's credential stays the one that a Go kman sealed.
export function adoptOpenAI({ data }: Install, { host, port, tls, serverName = "" }: Place, ...policies: string[]): string[] {
  const db = new DatabaseSync(path.join(data, "kman.db"));
  try {
    const { id } = db.prepare("SELECT id FROM upstreams WHERE name = 'openai'").get() as { id: string };
    db.prepare("UPDATE upstreams SET host = ?, port = ?, tls = ?, server_name = ? WHERE id = ?").run(host, port, Number(tls), serverName, id);
    const { credential } = db.prepare("SELECT id AS credential FROM credentials WHERE upstream_id = ? AND deleted_at IS NULL").get(id) as { credential: string };
    return policies.map((policy) => {
      const key = mint("virtual key", newKeyId());
      db.prepare("INSERT INTO virtual_keys (key_id, name, credential_id, kind, status, policy_json, policy_version, created_at, generation) VALUES (?1, 'adopted ' || ?1, ?2, 'standard', 'active', ?3, 1, 1767225600000, 1)").run(key.id, credential, policy);
      db.prepare("INSERT INTO key_secrets (key_id, secret_hash, state, created_at) VALUES (?, ?, 'current', 1767225600000)").run(key.id, key.hash);
      return key.reveal();
    });
  } finally {
    db.close();
  }
}
