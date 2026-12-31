import type { Auth as SpecAuth, Preset as BuiltIn, Spec } from "../registry/spec.ts";
import { parseAddress } from "../token/address.ts";
import type { Infer } from "./schema.ts";
import { Auth, Preset, PresetList } from "./schemas.ts";
import type { Admin } from "./service.ts";

export { Auth, Preset, PresetList };

export const listPresets = ({ options: { presets } }: Admin): Infer<typeof PresetList> => ({
  presets: presets.map(({ name, title, version, spec }) => ({
    name, title, version, profile: spec.profile, base_url: providerURL(spec), host: spec.host, port: spec.port, tls: spec.tls,
    path_allowlist: spec.paths, auth: shownAuth(spec.auth), sdk_env: spec.sdkEnv, sdk_base_path: spec.sdkBasePath,
  })),
});

// The provider's own base URL, as an app would use it without kman, with the port only when it is not the scheme's own.
function providerURL({ tls, host, port, sdkBasePath }: Spec): string {
  const [scheme, usual] = tls ? ["https", 443] : ["http", 80];
  const name = parseAddress(host) && host.includes(":") ? `[${host}]` : host;
  return `${scheme}://${name}${port === usual ? "" : `:${port}`}${sdkBasePath}`;
}

export const findPreset = (admin: Admin, name: string): BuiltIn | undefined => admin.options.presets.find((preset) => preset.name === name);

export const shownAuth = ({ style, header, basicUsername }: SpecAuth): Infer<typeof Auth> => ({ style, header, basic_username: basicUsername });
