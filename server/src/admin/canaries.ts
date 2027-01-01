// Canary keys (ADR 0013): virtual keys with no credential and no expiry, so they forward nothing and any use is a leak.
import { canaryById, createCanary as insertCanary, listCanaries as queryCanaries, resetCanary as resetRow, updateCanary as updateRow, type Canary as Row } from "../store/canaries.ts";
import * as keyRows from "../store/keys.ts";
import { formatAddress, formatNetwork, parseAddress, parseNetwork, plain } from "../token/address.ts";
import { quote } from "../token/text.ts";
import { mint, newKeyId } from "../token/token.ts";
import { checked, checkName, conflict, hasControl, invalid, stored } from "./errors.ts";
import { checkTags } from "./keys.ts";
import { publishedKeyNow } from "./published.ts";
import { array, encode, string, type Infer } from "./schema.ts";
import { Canary, CanaryList, CanaryOrigin, CanaryUpdate, CreateCanaryRequest, CreatedCanary } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings } from "./settings.ts";

export { Canary, CanaryList, CanaryOrigin, CanaryUpdate, CreateCanaryRequest, CreatedCanary };

const maxPlanted = 200;
const maxLabelPlanted = 60;
const maxIgnore = 100;
const minIgnoreBits4 = 16;
const minIgnoreBits6 = 32;
const maxBaseURL = 256;
const defaultVar = "OPENAI_API_KEY";
const envVar = /^[A-Z][A-Z0-9_]{0,63}$/;
const formats = ["env", "mcp", "shell", "ci"];

export type CanaryRef = { id: string };
type ShownCanary = Infer<typeof Canary>;

// What a virtual key or canary is called wherever a person is shown one (internal/admin/label.go).
export function keyLabel(name: string, planted: string, id: string): string {
  if (name !== "") return name;
  if (planted === "") return id;
  const runes = Array.from(planted);
  return runes.length > maxLabelPlanted ? `${runes.slice(0, maxLabelPlanted).join("")}…` : planted;
}

function checkPlanted(s: string): void {
  if (s.trim() === "") throw invalid("say where the canary is planted: an alert names the place");
  if (Buffer.byteLength(s) > maxPlanted) throw invalid(`where it is planted is over ${maxPlanted} bytes`);
  if (hasControl(s)) throw invalid("where it is planted holds a control character, such as a line break");
}

function checkBaseURL(raw: string): void {
  if (Buffer.byteLength(raw) > maxBaseURL) throw invalid(`base_url is over ${maxBaseURL} bytes`);
  if (Array.from(raw).some((ch) => (ch.codePointAt(0) ?? 0) <= 0x20 || ch === "\x7f" || `'"\\\`$`.includes(ch))) {
    throw invalid(`base_url ${quote(raw)} holds a space, a quote or a character a shell or an env file would read`);
  }
  if (!/^https?:\/\//i.test(raw) || /^https?:\/\/[^/?#]*@/i.test(raw)) {
    throw invalid(`base_url ${quote(raw)} is not an http or https URL without credentials`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid(`base_url ${quote(raw)} is not an http or https URL without credentials`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.host === "" || parsed.username !== "" || parsed.password !== "") {
    throw invalid(`base_url ${quote(raw)} is not an http or https URL without credentials`);
  }
}

function isMapped4In6(bytes: Uint8Array): boolean {
  return bytes.length === 16 && bytes.subarray(0, 12).every((b, i) => b === (i < 10 ? 0 : 255));
}

function ignoreList(entries: readonly string[]): string[] {
  if (entries.length > maxIgnore) throw invalid(`a canary ignores at most ${maxIgnore} addresses`);
  const out: string[] = [];
  for (const raw of entries) {
    const trimmed = raw.trim();
    let canonical: string;
    if (trimmed.includes("/")) {
      const slash = trimmed.lastIndexOf("/");
      const addr = parseAddress(trimmed.slice(0, slash));
      const net = parseNetwork(trimmed);
      if (!addr || !net) throw invalid(`ignore ${quote(raw)} is not an address or a network such as 192.0.2.0/24`);
      if (isMapped4In6(addr.bytes)) throw invalid(`ignore ${quote(raw)} is an IPv4 network written as IPv6: write it as IPv4`);
      if ((net.bytes.length === 4 && net.bits < minIgnoreBits4) || (net.bytes.length === 16 && net.bits < minIgnoreBits6)) {
        throw invalid(`ignore ${quote(raw)} is too wide: a list that held that many addresses would silence the canary (no wider than an IPv4 /${minIgnoreBits4} or an IPv6 /${minIgnoreBits6})`);
      }
      canonical = formatNetwork(net);
    } else {
      const addr = parseAddress(trimmed);
      if (!addr || addr.zone !== "") throw invalid(`ignore ${quote(raw)} is not an address or a network such as 192.0.2.0/24`);
      canonical = formatAddress(plain(addr));
    }
    if (out.includes(canonical)) throw invalid(`ignore ${quote(canonical)} is given twice`);
    out.push(canonical);
  }
  return out;
}

const baseVar = (keyVar: string): string => `${keyVar.replace(/_API_KEY$/, "")}_BASE_URL`;
const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

function plantSnippet(format: string, variable: string, baseURL: string, secret: string): string {
  if (format === "mcp") {
    const env: Record<string, string> = { [variable]: secret };
    if (baseURL !== "") env[baseVar(variable)] = baseURL;
    const sortedEnv = Object.fromEntries(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const server = variable.toLowerCase().split("_", 1)[0];
    return `${JSON.stringify({ mcpServers: { [server]: { env: sortedEnv } } }, null, 2)}\n`;
  }
  if (format === "shell") {
    const base = baseURL === "" ? "" : `export ${baseVar(variable)}=${shellQuote(baseURL)}\n`;
    return `${base}export ${variable}=${secret}\n`;
  }
  if (format === "ci") {
    const base = baseURL === "" ? "" : `gh variable set ${baseVar(variable)} --body ${shellQuote(baseURL)}\n`;
    return `${base}gh secret set ${variable} --body ${secret}\n`;
  }
  const base = baseURL === "" ? "" : `${baseVar(variable)}=${baseURL}\n`;
  return `${base}${variable}=${secret}\n`;
}

function canaryDTO(k: keyRows.VirtualKey, c: Row, expose: boolean): ShownCanary {
  const tags = parseStringList(`admin: canary ${k.id}: tags`, k.tagsJSON);
  const ignore = parseStringList(`admin: canary ${k.id}: ignore list`, c.ignoreJSON);
  const state = k.status === "revoked" ? "revoked" : c.firedAt !== 0 ? "fired" : "armed";
  let last_use: Infer<typeof CanaryOrigin> | undefined;
  if (c.fires > 0) {
    const u = c.last;
    last_use = {
      address: expose ? u.address : "",
      address_withheld: !expose && u.address !== "",
      country: u.country,
      asn: u.asn,
      as_org: u.asOrg,
      client: u.client,
    };
  }
  return {
    id: k.id,
    name: k.name,
    planted: c.planted,
    tags,
    state,
    ignore,
    created_at: k.createdAt,
    armed_at: c.armedAt,
    fired_at: c.firedAt || undefined,
    last_fired_at: c.lastFiredAt || undefined,
    fires: c.fires,
    last_use,
  };
}

function parseStringList(what: string, raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch (err) {
    throw new Error(`${what}: ${(err as Error).message}`, { cause: err });
  }
}

export async function createCanary(admin: Admin, caller: Caller, req: Infer<typeof CreateCanaryRequest>): Promise<Infer<typeof CreatedCanary>> {
  if (req.name !== "") checkName("canary", req.name);
  checkPlanted(req.planted);
  if (req.format !== "" && !formats.includes(req.format)) throw invalid(`format ${quote(req.format)} is not one of env, mcp, shell or ci`);
  if (req.var !== "" && !envVar.test(req.var)) {
    throw invalid(`var ${quote(req.var)}: use capital letters, digits and '_', starting with a letter, as an environment variable is named`);
  }
  if (req.base_url !== "") checkBaseURL(req.base_url);
  checkTags(req.tags);
  const ignore = ignoreList(req.ignore);
  const format = req.format || "env";
  const variable = req.var || defaultVar;
  const tagsJSON = encode(array(string), req.tags);
  const ignoreJSON = encode(array(string), ignore);
  const { version, policy } = checked(() => admin.options.normalizePolicy("{}"));
  const id = newKeyId(admin.options.random);
  const minted = mint("virtual key", id, admin.options.random);
  const secret = minted.reveal();

  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const key = stored(`key ${req.name || id}`, () =>
      keyRows.createKey(tx, { id, name: req.name, credentialId: "", kind: "canary", note: "", tagsJSON, policyJSON: policy, policyVersion: version, expiresAt: 0, createdAt: now }, minted.hash),
    );
    const canary = stored(`canary ${key.id}`, () => insertCanary(tx, { keyId: key.id, planted: req.planted, ignoreJSON, armedAt: now }));
    effects.change.keys.push(publishedKeyNow(tx, key));
    const dto = canaryDTO(key, canary, false);
    audit({ action: "canary.create", kind: "canary", id: key.id, after: encode(Canary, dto) });
    return { canary: dto, secret, format, snippet: plantSnippet(format, variable, req.base_url, secret) };
  });
}

export function listCanaries(admin: Admin, caller: Caller): Infer<typeof CanaryList> {
  return admin.read(caller, (tx) => {
    const { expose_client_addresses: expose } = loadSettings(tx, admin.options.settingDefaults);
    const canaries = queryCanaries(tx).map((c) => canaryDTO(keyRows.keyById(tx, c.keyId), c, expose));
    return { canaries, proxy_url: admin.options.proxyURL() };
  });
}

export function getCanary(admin: Admin, caller: Caller, { id }: CanaryRef): ShownCanary {
  return admin.read(caller, (tx) => {
    const { expose_client_addresses: expose } = loadSettings(tx, admin.options.settingDefaults);
    const canary = stored(`canary ${id}`, () => canaryById(tx, id));
    return canaryDTO(keyRows.keyById(tx, id), canary, expose);
  });
}

export async function resetCanary(admin: Admin, caller: Caller, { id }: CanaryRef): Promise<ShownCanary> {
  return admin.command(caller, ({ tx, now, audit }) => {
    const before = stored(`canary ${id}`, () => canaryById(tx, id));
    const key = keyRows.keyById(tx, id);
    if (key.status === "revoked") throw conflict(`canary ${id} is revoked, so it cannot be armed again: create a new one`);
    const { expose_client_addresses: expose } = loadSettings(tx, admin.options.settingDefaults);
    const { changed, canary } = stored(`canary ${id}`, () => resetRow(tx, id, now));
    const out = canaryDTO(key, canary, expose);
    if (changed) {
      audit({ action: "canary.reset", kind: "canary", id: key.id, before: encode(Canary, canaryDTO(key, before, false)), after: encode(Canary, canaryDTO(key, canary, false)) });
    }
    return out;
  });
}

export async function updateCanary(admin: Admin, caller: Caller, { id }: CanaryRef, req: Infer<typeof CanaryUpdate>): Promise<ShownCanary> {
  if (req.planted === undefined && req.tags === undefined && req.ignore === undefined) throw invalid("the update changes nothing");
  if (req.planted !== undefined) checkPlanted(req.planted);
  if (req.tags !== undefined) checkTags(req.tags);
  const nextIgnore = req.ignore === undefined ? undefined : encode(array(string), ignoreList(req.ignore));
  const nextTags = req.tags === undefined ? undefined : encode(array(string), req.tags);

  return admin.command(caller, ({ tx, effects, audit }) => {
    const before = stored(`canary ${id}`, () => canaryById(tx, id));
    let key = keyRows.keyById(tx, id);
    if (key.status === "revoked") throw conflict(`canary ${id} is revoked`);
    const { expose_client_addresses: expose } = loadSettings(tx, admin.options.settingDefaults);
    const planted = req.planted ?? before.planted;
    const ignoreJSON = nextIgnore ?? before.ignoreJSON;
    const tagsJSON = nextTags ?? key.tagsJSON;
    if (planted === before.planted && ignoreJSON === before.ignoreJSON && tagsJSON === key.tagsJSON) {
      return canaryDTO(key, before, expose);
    }
    const prior = encode(Canary, canaryDTO(key, before, false));
    if (tagsJSON !== key.tagsJSON) {
      key = stored(`canary ${id}`, () => keyRows.updateKey(tx, { ...key, tagsJSON }));
      effects.change.keys.push(publishedKeyNow(tx, key));
    }
    const canary = stored(`canary ${id}`, () => updateRow(tx, id, planted, ignoreJSON));
    audit({ action: "canary.update", kind: "canary", id: key.id, before: prior, after: encode(Canary, canaryDTO(key, canary, false)) });
    return canaryDTO(key, canary, expose);
  });
}
