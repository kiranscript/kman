import type { Auth, Preset, Spec } from "../registry/spec.ts";
import { listCredentials } from "../store/credentials.ts";
import { updateUpstream, type Upstream as Row } from "../store/upstreams.ts";
import { conflict, invalid, stored } from "./errors.ts";
import { findPreset } from "./presets.ts";
import { publishedUpstream } from "./published.ts";
import { upstreamByRef, type Ref } from "./refs.ts";
import { array, boolean, encode, int, int64, object, string, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";
import { columns, shown, Upstream, whole } from "./upstreams.ts";

// For the path allowlist there is one per rule: to alone for a rule added, from alone for one removed.
export const UpstreamChange = object("UpstreamChange", {
  field: string.doc("The upstream's field, by its name in the API."),
  from: string.omitempty.doc("What it holds now. Absent if nothing."),
  to: string.omitempty.doc("What the sync would set. Absent if nothing."),
});

export const UpstreamSyncPlan = object("UpstreamSyncPlan", {
  upstream: string,
  preset: string,
  from_version: int.doc("The version of the preset the upstream was last copied from."),
  to_version: int.doc("The version of the preset this kman holds."),
  up_to_date: boolean.doc("Whether this kman holds no newer version, so there is nothing to sync."),
  generation: int64.doc("The upstream's generation: pass it to the sync, which refuses if the upstream has changed since."),
  changes: array(UpstreamChange).doc(
    "What the sync would change, which undoes any edit made since the last copy. Empty when up to date, and possibly when only the version moves.",
  ),
});

export const UpstreamSyncRequest = object("UpstreamSyncRequest", {
  to_version: int.doc("The plan's to_version."),
  generation: int64.doc("The plan's generation."),
});

// Shows how an upstream differs from the preset it came from, changing nothing.
export const planUpstreamSync = (admin: Admin, caller: Caller, { ref }: Ref): Infer<typeof UpstreamSyncPlan> =>
  admin.read(caller, (tx) => {
    const row = upstreamByRef(tx, ref);
    const preset = presetOf(admin, row);
    const current = preset.version <= row.presetVersion;
    return {
      upstream: row.name, preset: preset.name, from_version: row.presetVersion, to_version: preset.version, up_to_date: current, generation: row.generation,
      changes: current ? [] : differences(publishedUpstream(row), preset.spec),
    };
  });

// Copies the newer preset into the upstream, which keeps its id, name and credentials. It applies what the plan showed or
// nothing: it refuses if the preset's version or the upstream has moved since.
export async function syncUpstream(admin: Admin, caller: Caller, { ref }: Ref, request: Infer<typeof UpstreamSyncRequest>): Promise<Infer<typeof Upstream>> {
  return admin.command(caller, ({ tx, now, effects, audit }) => {
    const before = upstreamByRef(tx, ref);
    const { name, version, spec } = presetOf(admin, before);
    if (version <= before.presetVersion) throw conflict(`upstream ${before.name} is at version ${before.presetVersion} of preset ${name}, and this kman holds nothing newer`);
    if (version !== request.to_version) throw conflict(`this kman holds version ${version} of preset ${name}, not ${request.to_version}: run the sync again`);
    if (before.generation !== request.generation) throw conflict(`upstream ${before.name} has changed since the plan: run the sync again`);
    const row = stored(`upstream ${before.name}`, () => updateUpstream(tx, { ...before, ...columns(spec), presetVersion: version, updatedAt: now }));
    effects.change.upstreams.push(publishedUpstream(row));
    audit({ action: "upstream.sync", kind: "upstream", id: row.id, before: encode(Upstream, shown(admin, before)), after: encode(Upstream, shown(admin, row)) });
    return whole(admin, row, listCredentials(tx));
  });
}

// The preset an upstream came from, as this kman holds it.
function presetOf(admin: Admin, row: Row): Preset {
  if (row.preset === "") throw invalid(`upstream ${row.name} was built by hand: it has no preset to sync with`);
  const preset = findPreset(admin, row.preset);
  if (!preset) throw conflict(`upstream ${row.name} came from preset ${row.preset}, which this kman does not hold`);
  return preset;
}

function differences(a: Spec, b: Spec): Infer<typeof UpstreamChange>[] {
  const field = (name: string, from: string | number | boolean, to: string | number | boolean) => (from === to ? [] : [{ field: name, from: String(from), to: String(to) }]);
  return [
    ...field("profile", a.profile, b.profile),
    ...field("host", a.host, b.host),
    ...field("port", a.port, b.port),
    ...field("tls", a.tls, b.tls),
    ...field("server_name", a.serverName, b.serverName),
    ...a.paths.filter((rule) => !b.paths.includes(rule)).flatMap((rule) => field("path_allowlist", rule, "")),
    ...b.paths.filter((rule) => !a.paths.includes(rule)).flatMap((rule) => field("path_allowlist", "", rule)),
    ...field("inject_usage", a.injectUsage, b.injectUsage),
    ...field("auth", authText(a.auth), authText(b.auth)),
    ...field("sdk_env", a.sdkEnv, b.sdkEnv),
    ...field("sdk_base_path", a.sdkBasePath, b.sdkBasePath),
  ];
}

function authText({ style, header, basicUsername }: Auth): string {
  if (style === "header") return header;
  return basicUsername === "" ? "basic, secret is user:password" : `basic, username ${basicUsername}`;
}
