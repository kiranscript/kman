import type { Auth as SpecAuth, Preset as BuiltIn, Spec } from "../registry/spec.ts";
import { parseAddress } from "../token/address.ts";
import { array, boolean, int, object, string, type Infer } from "./schema.ts";
import type { Admin } from "./service.ts";

export const Auth = object("Auth", {
  style: string.doc("header or basic."),
  header: string.omitempty.doc("For the header style, the template: Name: value {key}."),
  basic_username: string.omitempty.doc("For the basic style, the username. When absent, a credential's secret is the whole user:password."),
});

export const Preset = object("Preset", {
  name: string.doc("What AddUpstream's preset names."),
  title: string.doc("The provider's name, for people."),
  version: int,
  profile: string.doc("openai, anthropic or generic."),
  base_url: string.doc("The provider's own base URL: the scheme, host, port and sdk_base_path an upstream copied from it starts with."),
  host: string,
  port: int,
  tls: boolean,
  path_allowlist: array(string).doc("The rules a request must match, as METHOD /path."),
  auth: Auth,
  sdk_env: string.omitempty.doc("The variable an SDK for this provider reads its key from."),
  sdk_base_path: string.omitempty.doc("Appended to kman's proxy URL to make an SDK's base URL."),
});

export const PresetList = object("PresetList", { presets: array(Preset) });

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
