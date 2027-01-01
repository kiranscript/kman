import { checkSpec, type Spec } from "../registry/spec.ts";
import { deleteCredential, listCredentials, type Credential as CredentialRow } from "../store/credentials.ts";
import * as rows from "../store/upstreams.ts";
import { quote } from "../token/text.ts";
import { Credential, newCredential, shownCredential } from "./credentials.ts";
import { checked, checkName, invalid, stored } from "./errors.ts";
import { findPreset, shownAuth } from "./presets.ts";
import { removeOverridesOf } from "./priceoverrides.ts";
import { publishedUpstream } from "./published.ts";
import { refuseIfKeysDepend, upstreamByRef, type Ref } from "./refs.ts";
import { array, encode, string, type Infer } from "./schema.ts";
import { AddUpstreamRequest, Auth, Upstream, UpstreamList, UpstreamUpdate } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { AddUpstreamRequest, Upstream, UpstreamList, UpstreamUpdate };
type Shown = Infer<typeof Upstream>;
type Settable = Omit<Infer<typeof UpstreamUpdate>, "name">;

const defaultMultiplier = 1_000_000;
const maxMultiplier = 100_000_000; // x100, which a percentage typed by mistake exceeds

// Adds an upstream, copying its preset if it names one, with its first credential if it gives one.
export async function addUpstream(admin: Admin, caller: Caller, request: Infer<typeof AddUpstreamRequest>): Promise<Shown> {
  const { spec, version, name } = newSpec(admin, request);
  checkName("upstream", name);
  checkMultiplier(request.price_multiplier_ppm);
  const credentialName = request.credential?.name || name;
  if (request.credential) checkName("credential", credentialName);
  return admin.command(caller, (c) => {
    const row = stored(`upstream ${name}`, () =>
      rows.createUpstream(c.tx, {
        name, preset: request.preset, presetVersion: version, priceMultiplierPPM: request.price_multiplier_ppm ?? defaultMultiplier, createdAt: c.now,
        ...columns(spec),
      }),
    );
    c.effects.change.upstreams.push(publishedUpstream(row));
    const upstream = shown(admin, row);
    c.audit({ action: "upstream.create", kind: "upstream", id: row.id, after: encode(Upstream, upstream) });
    if (!request.credential) return upstream;
    return { ...upstream, credentials: [newCredential(admin, c, row, credentialName, request.credential.secret)] };
  });
}

// The spec that a request describes, valid, with the name and the preset version it takes.
function newSpec(admin: Admin, request: Infer<typeof AddUpstreamRequest>): { spec: Spec; version: number; name: string } {
  if (request.preset !== "") {
    const preset = findPreset(admin, request.preset);
    if (!preset) {
      const names = admin.options.presets.map(({ name }) => name).sort();
      throw invalid(`no preset ${quote(request.preset)}; the presets are ${names.join(", ")}`);
    }
    const spec = withSettings(preset.spec, request);
    checked(() => checkSpec(spec));
    return { spec, version: preset.version, name: request.name || preset.name };
  }
  const { profile = "generic", tls = true } = request;
  const header = profile === "anthropic" ? "x-api-key: {key}" : "Authorization: Bearer {key}";
  const blank: Spec = {
    profile, host: "", port: 0, tls, serverName: "", paths: [], injectUsage: false, auth: { style: "header", header, basicUsername: "" },
    sdkEnv: "", sdkBasePath: "",
  };
  const spec = withSettings(blank, request);
  spec.port ||= tls ? 443 : 80;
  checked(() => checkSpec(spec));
  return { spec, version: 0, name: request.name };
}

const withSettings = (spec: Spec, s: Settable): Spec => ({
  profile: s.profile ?? spec.profile,
  host: s.host ?? spec.host,
  port: s.port ?? spec.port,
  tls: s.tls ?? spec.tls,
  serverName: s.server_name ?? spec.serverName,
  paths: s.path_allowlist ?? spec.paths,
  injectUsage: s.inject_usage ?? spec.injectUsage,
  auth: s.auth ? { style: s.auth.style, header: s.auth.header, basicUsername: s.auth.basic_username } : spec.auth,
  sdkEnv: s.sdk_env ?? spec.sdkEnv,
  sdkBasePath: s.sdk_base_path ?? spec.sdkBasePath,
});

function checkMultiplier(ppm: number | undefined): void {
  if (ppm === undefined || (ppm > 0 && ppm <= maxMultiplier)) return;
  throw invalid(`price_multiplier_ppm ${ppm} is out of range: it is above 0 and at most ${maxMultiplier} (x100), and 1000000 is x1`);
}

// Every upstream with its credentials, by name.
export const listUpstreams = (admin: Admin, caller: Caller): Infer<typeof UpstreamList> =>
  admin.read(caller, (tx) => {
    const credentials = listCredentials(tx);
    return { upstreams: rows.listUpstreams(tx).map((row) => withBaseURL(admin, whole(admin, row, credentials))) };
  });

export const getUpstream = (admin: Admin, caller: Caller, { ref }: Ref): Shown =>
  admin.read(caller, (tx) => withBaseURL(admin, whole(admin, upstreamByRef(tx, ref), listCredentials(tx))));

// Changes what it is given. The preset's record stays: a later sync shows the operator what it would undo.
export async function updateUpstream(admin: Admin, caller: Caller, { ref }: Ref, update: Infer<typeof UpstreamUpdate>): Promise<Shown> {
  if (update.name !== undefined) checkName("upstream", update.name);
  checkMultiplier(update.price_multiplier_ppm);
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const before = upstreamByRef(tx, ref);
    const spec = withSettings(publishedUpstream(before), update);
    checked(() => checkSpec(spec));
    const wanted: rows.Upstream = {
      ...before, ...columns(spec),
      name: update.name ?? before.name, priceMultiplierPPM: update.price_multiplier_ppm ?? before.priceMultiplierPPM,
    };
    if (sameRow(before, wanted)) return whole(admin, before, listCredentials(tx));
    const row = stored(`upstream ${wanted.name}`, () => rows.updateUpstream(tx, { ...wanted, updatedAt: now }));
    effects.change.upstreams.push(publishedUpstream(row));
    audit({ action: "upstream.update", kind: "upstream", id: row.id, before: encode(Upstream, shown(admin, before)), after: encode(Upstream, shown(admin, row)) });
    return whole(admin, row, listCredentials(tx));
  });
}

const sameRow = (a: rows.Upstream, b: rows.Upstream) => (Object.keys(a) as (keyof rows.Upstream)[]).every((column) => a[column] === b[column]);

// Deletes an upstream with its credentials and its price overrides, unless a virtual key that is not revoked depends on it.
export async function removeUpstream(admin: Admin, caller: Caller, { ref }: Ref): Promise<Shown> {
  return admin.command(caller, (c) => {
    const { tx, now, effects, audit } = c;
    const row = upstreamByRef(tx, ref);
    const removed = whole(admin, row, listCredentials(tx));
    for (const credential of removed.credentials) {
      refuseIfKeysDepend(tx, credential.id, `upstream ${row.name}`);
      deleteCredential(tx, credential.id, now);
      effects.change.deletedCredentials.push(credential.id);
      audit({ action: "credential.delete", kind: "credential", id: credential.id, before: encode(Credential, credential) });
    }
    rows.deleteUpstream(tx, row.id, now);
    effects.change.deletedUpstreams.push(row.id);
    removeOverridesOf(admin, c, row);
    audit({ action: "upstream.delete", kind: "upstream", id: row.id, before: encode(Upstream, shown(admin, row)) });
    return removed;
  });
}

// A spec as the store has it.
export const columns = (spec: Spec) => ({
  profile: spec.profile, host: spec.host, port: spec.port, tls: spec.tls, serverName: spec.serverName, injectUsage: spec.injectUsage,
  pathAllowlistJSON: encode(array(string), spec.paths), authJSON: encode(Auth, shownAuth(spec.auth)), sdkEnv: spec.sdkEnv, sdkBasePath: spec.sdkBasePath,
});

// An upstream as the audit log records it: without its credentials, which have entries of their own, or its base URL.
export function shown(admin: Admin, row: rows.Upstream): Shown {
  const { paths, auth } = publishedUpstream(row);
  return {
    id: row.id, name: row.name, preset: row.preset, preset_version: row.presetVersion, profile: row.profile, host: row.host, port: row.port, tls: row.tls,
    update_available: (findPreset(admin, row.preset)?.version ?? 0) > row.presetVersion,
    server_name: row.serverName, path_allowlist: paths, inject_usage: row.injectUsage, auth: shownAuth(auth), sdk_env: row.sdkEnv, sdk_base_path: row.sdkBasePath,
    price_multiplier_ppm: row.priceMultiplierPPM, credentials: [], base_url: "", created_at: row.createdAt, updated_at: row.updatedAt,
  };
}

// An upstream with those of the credentials that are its own.
export const whole = (admin: Admin, row: rows.Upstream, credentials: CredentialRow[]): Shown => ({
  ...shown(admin, row),
  credentials: credentials.filter(({ upstreamId }) => upstreamId === row.id).map((credential) => shownCredential(credential, row.name)),
});

function withBaseURL(admin: Admin, upstream: Shown): Shown {
  const proxy = admin.options.proxyURL();
  return proxy === "" ? upstream : { ...upstream, base_url: proxy + upstream.sdk_base_path };
}
