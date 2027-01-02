// Runtime status, GeoIP hot-reload updates, online database restore, and online file-based master-key rekey.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendAudit } from "../store/audit.ts";
import { createSetupToken, deleteExpiredSetupTokens, hasOperatorPassword, revokeAllDashboardSessions } from "../store/browserauth.ts";
import { listCredentials } from "../store/credentials.ts";
import { currentDataKey, replaceDataKey, sealedSecrets } from "../store/datakeys.ts";
import { StoreError } from "../store/errors.ts";
import { newId } from "../store/ids.ts";
import { listKeys } from "../store/keys.ts";
import { prepareBackup, type Backup } from "../store/restore.ts";
import { Store } from "../store/store.ts";
import { databaseFile, stagePrefix } from "../store/swap.ts";
import { listUpstreams } from "../store/upstreams.ts";
import { errorText } from "../token/text.ts";
import { isPlainHTTPURL } from "../token/url.ts";
import { replaceKeyFile } from "../vault/keyfile.ts";
import { encodeMasterKey, fileSource, newMasterKey } from "../vault/keysource.ts";
import { Vault, WrongMasterKey } from "../vault/vault.ts";
import { AdminError, conflict, invalid } from "./errors.ts";
import { Event, listStoredEvents } from "./events.ts";
import { load } from "./load.ts";
import { publishedOverrides } from "./priceoverrides.ts";
import { listPrices } from "./prices.ts";
import { array, boolean, encode, int, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings } from "./settings.ts";
import { UpdateStatus } from "./update.ts";

const dayMs = 24 * 60 * 60 * 1000;
const setupTokenLifeMs = 60 * 60 * 1000;
const unpricedCode = "unknown_model_price";
const unpricedLookback = 1000;
const unpricedScanBatch = 500;
const unpricedScanPages = 10;

export const GeoIPStatus = object("GeoIPStatus", {
  country: boolean,
  asn: boolean,
  country_path: string.omitempty,
  asn_path: string.omitempty,
  updated_at: time.optional,
  age_days: int,
});
export type GeoIPStatusValue = Infer<typeof GeoIPStatus>;

export const GeoIPUpdateRequest = object("GeoIPUpdateRequest", {
  source: string.omitempty,
});

export const UnpricedModelKey = object("UnpricedModelKey", {
  id: string,
  name: string,
});

export const UnpricedModel = object("UnpricedModel", {
  model: string,
  upstream: string,
  preset: string.omitempty,
  refused: int,
  keys: array(UnpricedModelKey),
  last_seen: time,
});

export const SystemStatus = object("SystemStatus", {
  version: string,
  commit: string,
  built_at: string,
  proxy_url: string,
  dashboard_url: string,
  key_source: string,
  can_rekey_online: boolean,
  rekey_guidance: string,
  demo: boolean,
  geoip: GeoIPStatus,
  update: UpdateStatus,
  unpriced_models: array(UnpricedModel),
});

export const RestoreResult = object("RestoreResult", {
  ok: boolean,
  schema_version: int,
  install_id: string,
  data_key_id: string,
  revoked_sessions: int,
  needs_setup: boolean,
  setup_token: string.omitempty,
});

export const RekeyResult = object("RekeyResult", {
  ok: boolean,
  data_key_id: string,
  kek_fingerprint: string,
  secrets: int,
});

const RestoreAudit = object("RestoreAudit", {
  schema_version: int,
  install_id: string,
  data_key_id: string,
  revoked_sessions: int,
});

const RekeyAudit = object("RekeyAudit", {
  data_key: string,
  kek_fingerprint: string,
  key_source: string,
  secrets: int.omitempty,
});

const SetupTokenAudit = object("SetupTokenAudit", {
  id: string,
  purpose: string,
  expires_at: time,
});

const wrongMasterKeyMessage = "the active master key does not open this backup (it was made under another master key or before a rekey)";

function checkCaller({ actor }: Caller): void {
  if (actor === "") throw new AdminError("unauthorized", "no caller: every admin command needs an actor");
}

function rekeyGuidance(keySource: string): string {
  switch (keySource) {
    case "env":
      return "Online rekey is unavailable because kman uses the env key source ($KMAN_MASTER_KEY). Rotate $KMAN_MASTER_KEY in your host environment manager (generating a key with kman keygen) while stopped, or switch to a file key source.";
    case "systemd-creds":
      return "Online rekey is unavailable because kman uses systemd-creds. Generate a new key with kman keygen, encrypt it with systemd-creds encrypt --name=master.key, update LoadCredentialEncrypted= in your systemd unit, and restart kman.";
    case "passphrase":
      return "Online rekey is unavailable because kman uses a passphrase-sealed key file, which requires interactive terminal entry.";
    default:
      return 'Online rekey is only available when key_source is "file".';
  }
}

function withAgeDays(status: GeoIPStatusValue, now: number): GeoIPStatusValue {
  if (status.updated_at !== undefined && now > status.updated_at) {
    return { ...status, age_days: Math.floor((now - status.updated_at) / dayMs) };
  }
  return { ...status, age_days: 0 };
}

function currentGeoIPStatus(admin: Admin): GeoIPStatusValue {
  const { geoipStatus, geoip, now } = admin.options;
  const base: GeoIPStatusValue = geoipStatus
    ? { ...geoipStatus() }
    : { ...(geoip?.() ?? { country: false, asn: false }), country_path: "", asn_path: "", age_days: 0 };
  return withAgeDays(base, now());
}

export function systemStatus(admin: Admin, caller: Caller): Infer<typeof SystemStatus> {
  checkCaller(caller);
  const { buildInfo, proxyURL, dashboardURL, keySourceType = "", masterKeyFile = "", demo = false, update } = admin.options;
  const canRekey = keySourceType === "file" && masterKeyFile !== "";
  return {
    version: buildInfo?.version ?? "",
    commit: buildInfo?.commit ?? "",
    built_at: buildInfo?.builtAt ?? "",
    proxy_url: proxyURL(),
    dashboard_url: dashboardURL?.() ?? "",
    key_source: keySourceType,
    can_rekey_online: canRekey,
    rekey_guidance: canRekey ? "" : rekeyGuidance(keySourceType),
    demo,
    geoip: currentGeoIPStatus(admin),
    update: update?.() ?? { enabled: false, current: "", latest: "", available: false, url: "", error: "" },
    unpriced_models: unpricedModels(admin, caller),
  };
}

export function checkGeoIPSourceURL(raw: string): void {
  if (!isPlainHTTPURL(raw)) {
    throw invalid("invalid GeoIP source URL: must be an http or https URL without credentials");
  }
}

export async function updateGeoIP(admin: Admin, caller: Caller, req: Infer<typeof GeoIPUpdateRequest>): Promise<GeoIPStatusValue> {
  checkCaller(caller);
  if (req.source !== "") checkGeoIPSourceURL(req.source);
  const updater = admin.options.updateGeoIP;
  if (!updater) throw conflict("GeoIP updates are not configured");
  return admin.geoipExclusive(async () => {
    const before = currentGeoIPStatus(admin);
    const after = withAgeDays(await updater(req.source), admin.options.now());
    await admin.command(caller, ({ audit }) => {
      audit({ action: "geoip.update", kind: "geoip", id: "install", before: encode(GeoIPStatus, before), after: encode(GeoIPStatus, after) });
    });
    return after;
  });
}

// Creates a private staging directory inside the data directory for uploading a backup to restoreDatabase.
export function openRestoreStage(admin: Admin): { stage: string; target: string; cleanup: () => void } {
  const stage = fs.mkdtempSync(path.join(path.dirname(admin.options.store.file), stagePrefix.restore));
  return {
    stage,
    target: path.join(stage, databaseFile),
    cleanup: () => fs.rmSync(stage, { recursive: true, force: true }),
  };
}

// Validates a staged backup in full before touching anything live, swaps the database, reloads vault/registry/settings/
// overrides/meter across both threads, ends every dashboard session (pre- and post-backup), and audits data.restore.
export async function restoreDatabase(admin: Admin, caller: Caller, stage: string): Promise<Infer<typeof RestoreResult>> {
  checkCaller(caller);
  if (stage === "") throw invalid("backup file is required");
  const { store, vault, now, alerts, prepareBackup: prepare, drainBackups, applyRestore, settingDefaults, random = crypto.randomBytes } = admin.options;

  let backup: Backup;
  try {
    backup = await (prepare ? prepare(stage, now()) : Promise.resolve(prepareBackup(stage, now())));
  } catch (err) {
    throw invalid(errorText(err));
  }

  const newVault = await unlockBackupVault(admin, backup);
  let consumed = false;
  try {
    for (const secret of backup.secrets) {
      let plain: Uint8Array;
      try {
        plain = newVault.open(secret.id, secret);
      } catch (err) {
        throw invalid(`backup secret ${secret.id} cannot be decrypted with the active master key: ${errorText(err)}`);
      }
      plain.fill(0);
    }

    // Dry-run the full post-swap load against the staged database before touching live state.
    let staged: Store | undefined;
    try {
      staged = Store.open(stage, now());
      const dryLoaded = load(staged, newVault);
      try {
        staged.do((tx) => {
          loadSettings(tx, settingDefaults);
          publishedOverrides(tx);
        });
        admin.options.check?.(dryLoaded.change);
      } finally {
        for (const [, secret] of dryLoaded.secrets) secret.fill(0);
        for (const [, secret] of dryLoaded.channels) secret.fill(0);
      }
    } catch (err) {
      throw invalid(`backup contains invalid configuration: ${errorText(err)}`);
    } finally {
      staged?.close();
    }

    return await admin.exclusive(async () => {
      const resumeSettling = admin.settling.pause();
      const resumeRetention = admin.retention.pause();
      let pausedStreams = false;
      try {
        await drainBackups?.();
        try {
          store.replace(stage);
        } catch (err) {
          if (err instanceof StoreError && err.problem === "held") throw conflict(err.message);
          throw err;
        }
        admin.sessionEnds.endAll();
        admin.stopEventStreams();
        pausedStreams = true;

        const loaded = load(store, newVault);
        const { settings, overrides, hasOperator } = store.do((tx) => ({
          settings: loadSettings(tx, settingDefaults),
          overrides: publishedOverrides(tx),
          hasOperator: hasOperatorPassword(tx),
        }));
        vault.become(newVault);
        consumed = true;

        const at = now();
        const setupSecret = hasOperator ? "" : Buffer.from(random(32)).toString("base64url");
        const setupHash = setupSecret ? crypto.hash("sha256", Buffer.from(setupSecret, "base64url"), "buffer") : undefined;

        const revokedIds = store.do((tx) => {
          const revoked = revokeAllDashboardSessions(tx, at);
          if (setupHash) {
            deleteExpiredSetupTokens(tx, at);
            const row = createSetupToken(tx, setupHash, "setup", at, at + setupTokenLifeMs);
            const appended = appendAudit(tx, {
              ts: at,
              actor: caller.actor,
              action: "dashboard.setup_token",
              targetKind: "setup_token",
              targetId: row.id,
              incidentId: 0,
              beforeJSON: "",
              afterJSON: encode(SetupTokenAudit, { id: row.id, purpose: row.purpose, expires_at: row.expiresAt }),
              clientIP: caller.clientIP,
              requestId: "",
            });
            alerts?.alertAudit(tx, appended);
          }
          const appended = appendAudit(tx, {
            ts: at,
            actor: caller.actor,
            action: "data.restore",
            targetKind: "store",
            targetId: "install",
            incidentId: 0,
            beforeJSON: "",
            afterJSON: encode(RestoreAudit, {
              schema_version: backup.schemaVersion,
              install_id: backup.installId,
              data_key_id: backup.dataKey.id,
              revoked_sessions: revoked.length,
            }),
            clientIP: caller.clientIP,
            requestId: "",
          });
          alerts?.alertAudit(tx, appended);
          return revoked;
        });

        admin.backoff.reset();
        admin.resetCaches();
        await applyRestore?.({ ...loaded, settings, overrides });
        alerts?.wake();
        return {
          ok: true,
          schema_version: backup.schemaVersion,
          install_id: backup.installId,
          data_key_id: backup.dataKey.id,
          revoked_sessions: revokedIds.length,
          needs_setup: !hasOperator,
          setup_token: setupSecret,
        };
      } finally {
        if (pausedStreams) admin.resumeEventStreams();
        resumeSettling();
        resumeRetention();
      }
    });
  } finally {
    if (!consumed) newVault.close();
  }
}

async function unlockBackupVault(admin: Admin, backup: Backup): Promise<Vault> {
  const { keySource, store, vault } = admin.options;
  if (keySource) {
    try {
      return await Vault.unlock(keySource, backup.dataKey);
    } catch (err) {
      if (err instanceof WrongMasterKey) throw invalid(wrongMasterKeyMessage);
      throw err;
    }
  }
  const current = store.do(currentDataKey);
  if (backup.dataKey.fingerprint !== current.fingerprint) throw invalid(wrongMasterKeyMessage);
  if (
    backup.dataKey.id !== current.id ||
    !Buffer.from(backup.dataKey.wrapped).equals(current.wrapped) ||
    !Buffer.from(backup.dataKey.nonce).equals(current.nonce)
  ) {
    throw conflict("passphrase key source cannot unwrap a backup with a different data key while running; stop kman to restore");
  }
  return vault.clone();
}

// Generates a new master key and data key when key_source is "file", reseals every live secret, replaces the key file
// atomically, commits the new data key and secrets in one durable transaction, swaps the live vault, and truncates the WAL
// so no old ciphertext remains in the database, its free pages, or its log.
export async function rekeyMasterKey(admin: Admin, caller: Caller): Promise<Infer<typeof RekeyResult>> {
  checkCaller(caller);
  const { keySourceType = "", masterKeyFile = "", store, vault, now, alerts, drainBackups } = admin.options;
  if (keySourceType !== "file" || masterKeyFile === "") throw conflict(rekeyGuidance(keySourceType));

  return admin.exclusive(async () => {
    await drainBackups?.();
    const { old, secrets } = store.do((tx) => ({ old: currentDataKey(tx), secrets: sealedSecrets(tx) }));
    const beforeVault = await Vault.unlock(fileSource(masterKeyFile), old);
    const newMK = newMasterKey();
    const newKeyBytes = encodeMasterKey(newMK);
    let afterVault: Vault | undefined;
    try {
      const nextId = newId("dek_");
      const created = await Vault.create({ name: `new key file ${masterKeyFile}.new`, masterKey: () => Uint8Array.from(newMK) }, nextId);
      afterVault = created.vault;
      if (created.wrapped.fingerprint === old.fingerprint) throw conflict("the new master key is the one already in use");

      const resealed = secrets.map((secret) => {
        const plain = beforeVault.open(secret.id, secret);
        try {
          return { ...secret, ...afterVault!.seal(secret.id, plain) };
        } finally {
          plain.fill(0);
        }
      });

      const keyFile = replaceKeyFile(masterKeyFile, newKeyBytes);
      const at = now();
      try {
        store.durably((tx) => {
          replaceDataKey(tx, old.id, created.wrapped, resealed, at);
          const appended = appendAudit(tx, {
            ts: at,
            actor: caller.actor,
            action: "vault.rekey",
            targetKind: "data_key",
            targetId: created.wrapped.id,
            incidentId: 0,
            beforeJSON: encode(RekeyAudit, { data_key: old.id, kek_fingerprint: old.fingerprint, key_source: keySourceType, secrets: 0 }),
            afterJSON: encode(RekeyAudit, { data_key: created.wrapped.id, kek_fingerprint: created.wrapped.fingerprint, key_source: keySourceType, secrets: resealed.length }),
            clientIP: caller.clientIP,
            requestId: "",
          });
          alerts?.alertAudit(tx, appended);
        });
      } catch (err) {
        keyFile.undo();
        throw err;
      }
      // Swap the live vault before removing the backup key file so a cleanup failure never
      // leaves the running process holding the retired DEK while disk holds the new one.
      vault.become(afterVault);
      afterVault = undefined;
      try {
        keyFile.keep();
      } catch {
        // Best-effort cleanup of .before-rekey; the new key file and database are already committed.
      }
      if (!store.forgetReplaced()) store.forgetReplaced();
      alerts?.wake();
      return {
        ok: true,
        data_key_id: created.wrapped.id,
        kek_fingerprint: created.wrapped.fingerprint,
        secrets: resealed.length,
      };
    } finally {
      newMK.fill(0);
      newKeyBytes.fill(0);
      beforeVault.close();
      afterVault?.close();
    }
  });
}

type UnpricedCache = { newest: number; events: Infer<typeof Event>[] };
const unpricedCaches = new WeakMap<Admin, UnpricedCache>();

function unpricedCache(admin: Admin): UnpricedCache {
  let cache = unpricedCaches.get(admin);
  if (!cache) {
    cache = { newest: 0, events: [] };
    unpricedCaches.set(admin, cache);
    admin.unpricedResetters.add(() => {
      cache!.newest = 0;
      cache!.events = [];
    });
  }
  return cache;
}

function unpricedModels(admin: Admin, caller: Caller): Infer<typeof UnpricedModel>[] {
  if (!admin.options.prices) return [];
  const events = unpricedRefusals(admin, caller);
  if (events.length === 0) return [];
  const { keys, credentials, upstreams } = admin.read(caller, (tx) => ({
    keys: listKeys(tx),
    credentials: listCredentials(tx),
    upstreams: listUpstreams(tx),
  }));
  const upstreamById = new Map(upstreams.map((u) => [u.id, u]));
  const credentialUpstream = new Map(credentials.map((c) => [c.id, c.upstreamId]));
  const keyUpstream = new Map<string, { name: string; preset: string; keyName: string }>();
  for (const key of keys) {
    const upstreamId = credentialUpstream.get(key.credentialId);
    const upstream = upstreamId ? upstreamById.get(upstreamId) : undefined;
    if (upstream) keyUpstream.set(key.id, { name: upstream.name, preset: upstream.preset, keyName: key.name || key.id });
  }
  const out: Infer<typeof UnpricedModel>[] = [];
  const index = new Map<string, number>();
  for (const event of events) {
    const info = keyUpstream.get(event.key_id);
    if (!info) continue;
    const tag = `${info.name}\0${event.model}`;
    let at = index.get(tag);
    if (at === undefined) {
      at = modelHasPrice(admin, caller, event.model, info.name, info.preset) ? -1 : out.length;
      if (at >= 0) out.push({ model: event.model, upstream: info.name, preset: info.preset, refused: 0, keys: [], last_seen: event.time });
      index.set(tag, at);
    }
    if (at < 0) continue;
    const row = out[at];
    row.refused++;
    if (!row.keys.some((k) => k.id === event.key_id)) row.keys.push({ id: event.key_id, name: info.keyName });
  }
  return out;
}

function unpricedRefusals(admin: Admin, caller: Caller): Infer<typeof Event>[] {
  const last = listStoredEvents(admin, caller, { key: "", kind: "", code: "", before: 0, limit: 1 });
  if (last.events.length === 0) return [];
  const cache = unpricedCache(admin);
  const newest = last.events[0].id;
  if (cache.newest === newest) return cache.events;
  if (cache.newest !== 0 && newest > cache.newest) {
    const fresh = unpricedRefusalsSince(admin, caller, cache.newest);
    if (fresh) {
      cache.newest = newest;
      cache.events = [...fresh, ...cache.events].slice(0, unpricedLookback);
      return cache.events;
    }
  }
  const page = listStoredEvents(admin, caller, { key: "", kind: "", code: unpricedCode, before: 0, limit: unpricedLookback });
  cache.newest = newest;
  cache.events = page.events;
  return cache.events;
}

function unpricedRefusalsSince(admin: Admin, caller: Caller, since: number): Infer<typeof Event>[] | undefined {
  const found: Infer<typeof Event>[] = [];
  let before = 0;
  for (let i = 0; i < unpricedScanPages; i++) {
    const page = listStoredEvents(admin, caller, { key: "", kind: "", code: "", before, limit: unpricedScanBatch });
    for (const event of page.events) {
      if (event.id <= since) return found;
      if (event.refusal_code === unpricedCode) found.push(event);
    }
    if (!page.more) return found;
    before = page.next_before;
  }
  return undefined;
}

function modelHasPrice(admin: Admin, caller: Caller, model: string, upstream: string, preset: string): boolean {
  if (model === "") return false;
  const list = listPrices(admin, caller, { preset: "", model });
  return (
    list.overrides.some((o) => o.model === model && (o.upstream === "" || o.upstream === upstream)) ||
    list.models.some((m) => m.model === model && (m.preset === "" || m.preset === preset))
  );
}
