// kman.yaml. kman serve reads it once, at startup; what changes while kman runs is in the settings table instead.
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { isMap, isScalar, stringify, type ParsedNode } from "yaml";
import { parseProxy } from "../admin/proxies.ts";
import { errorCode, errorText, quote } from "../token/text.ts";
import { isLoopbackHost, splitHostPort } from "./hostport.ts";
import type { Env } from "./sys.ts";
import { parseYAML, tagOf, type Decoder } from "./yaml.ts";

export const configFile = "kman.yaml";
export const keyFileVariable = "KMAN_MASTER_KEY_FILE"; // for the file key source, such as a mounted secret
export const unixPrefix = "unix:"; // marks a listen address as the path of a socket

const pair = { type: "main.ListenerTLS", fields: { cert_file: "string", key_file: "string" } } as const;
const dashboard = { type: "main.fields", fields: { url: "string", trusted_proxies: "strings" } } as const;

const shape = {
  type: "main.Config",
  fields: {
    data_dir: "string",
    key_source: "string",
    master_key_file: "string", // of the file and passphrase sources
    allow_key_in_data_dir: "bool",
    proxy_listen: "string",
    admin_listen: "string", // host:port, or unix:<path>
    allow_plain_http: "bool", // lets the admin listener do without TLS off loopback
    tls: { type: "main.TLSConfig", fields: { proxy: pair, admin: pair, dashboard: pair } },
    metrics_listen: "string", // serves /metrics to anyone who can reach it
    trusted_proxies: "strings", // in front of the proxy listener, whose X-Forwarded-For is believed
    retention: "string",
    update_check: "bool",
    geoip: { type: "main.GeoIPConfig", fields: { country_db: "string", asn_db: "string", source: "string" } },
    // It has a trusted_proxies of its own, for the address an audit entry records.
    dashboard: { type: "main.DashboardConfig", fields: { ...dashboard.fields, disabled: "bool" }, decode: decodeDashboard },
    dashboard_listen: "string", // where the dashboard is when admin_listen is a socket
  },
} as const;

export type Config = ReturnType<typeof parseYAML<typeof shape>>;
export type ListenerTLS = Config["tls"]["proxy"];

export const hasTLS = (tls: ListenerTLS) => tls.cert_file !== "" || tls.key_file !== "";

function decodeDashboard(node: ParsedNode, decoder: Decoder): Config["dashboard"] {
  if (isScalar(node) && tagOf(node) === "!!bool") return { url: "", trusted_proxies: [], disabled: /^f/i.test(node.value as string) };
  if (!isMap(node)) throw new Error("dashboard must be true, false or a mapping with url or trusted_proxies");
  for (const { key } of node.items) {
    const name = isScalar(key) ? (key.value as string) : "";
    if (!Object.hasOwn(dashboard.fields, name)) throw new Error(`unknown dashboard setting ${quote(name)}`);
  }
  return { ...(decoder.struct(node, dashboard) as { url: string; trusted_proxies: string[] }), disabled: false };
}

export function loadConfig(file: string, env: Env): Config {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    throw errorCode(err) === "ENOENT" ? new Error(`${file} does not exist: start kman or kman serve to initialize it`) : new Error(errorText(err), { cause: err });
  }
  try {
    if (!isUtf8(bytes)) throw new Error("yaml: invalid UTF-8");
    const config = parseYAML(bytes.toString(), shape);
    if (env[keyFileVariable] && config.key_source === "file") config.master_key_file = env[keyFileVariable];
    if (env["KMAN_GEOIP_SOURCE"]) config.geoip.source = env["KMAN_GEOIP_SOURCE"];
    checkConfig(config);
    return config;
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`, { cause: err });
  }
}

const keySources = ["file", "systemd-creds", "passphrase", "env"];

// Refuses a config that kman can't run safely.
export function checkConfig(c: Config): void {
  const refuse = (why: string) => {
    throw new Error(why);
  };
  if (c.data_dir === "") refuse("data_dir is not set");
  if (!path.isAbsolute(c.data_dir)) refuse(`data_dir ${quote(c.data_dir)} is not an absolute path`);
  if (c.key_source === "") refuse("key_source is not set");
  if (!keySources.includes(c.key_source)) refuse(`key_source ${quote(c.key_source)} is not one of ${keySources.join(", ")}`);
  if (["file", "passphrase"].includes(c.key_source) && c.master_key_file === "") refuse(`key_source ${c.key_source} needs master_key_file`);
  for (const proxy of c.trusted_proxies) parseProxy("trusted_proxies", proxy);
  for (const proxy of c.dashboard.trusted_proxies) parseProxy("dashboard.trusted_proxies", proxy);
  if (!["", "default", "keep_everything"].includes(c.retention)) {
    refuse(`retention ${quote(c.retention)} is not default or keep_everything: kman prunes to its defaults, or never`);
  }
  for (const name of ["country_db", "asn_db"] as const) {
    if (c.geoip[name] !== "" && !path.isAbsolute(c.geoip[name])) refuse(`geoip.${name} ${quote(c.geoip[name])} is not an absolute path`);
  }
  if (c.geoip.source !== "" && !isPlainURL(c.geoip.source)) refuse(`geoip.source ${quote(c.geoip.source)} must be an http or https URL without credentials`);
  for (const [name, tls] of Object.entries(c.tls)) {
    if (hasTLS(tls) && (tls.cert_file === "" || tls.key_file === "")) refuse(`tls.${name} needs both cert_file and key_file`);
  }
  if (c.metrics_listen !== "") {
    if (c.metrics_listen.startsWith(unixPrefix)) refuse("metrics_listen must be host:port");
    hostOf("metrics_listen", c.metrics_listen);
  }
  if (c.proxy_listen.startsWith(unixPrefix)) refuse("proxy_listen must be host:port; only the admin listener can be a Unix socket");
  hostOf("proxy_listen", c.proxy_listen);
  if (c.admin_listen.startsWith(unixPrefix)) {
    if (!path.isAbsolute(c.admin_listen.slice(unixPrefix.length))) refuse(`admin_listen ${quote(c.admin_listen)}: the socket path is not absolute`);
    if (c.dashboard.disabled || c.dashboard_listen === "") return;
    if (!isLoopbackHost(hostOf("dashboard_listen", c.dashboard_listen)) && !hasTLS(c.tls.dashboard) && !c.allow_plain_http) {
      refuse("dashboard_listen off loopback needs tls.dashboard or allow_plain_http: true");
    }
    return;
  }
  if (!isLoopbackHost(hostOf("admin_listen", c.admin_listen)) && !hasTLS(c.tls.admin) && !c.allow_plain_http) {
    refuse(
      `admin_listen ${c.admin_listen} is not a loopback address, and plain HTTP there would send admin tokens in the clear: ` +
        "set tls.admin, or set allow_plain_http: true if something in front of kman terminates TLS",
    );
  }
}

function hostOf(setting: string, address: string): string {
  if (address === "") throw new Error(`${setting} is not set`);
  try {
    return splitHostPort(address)[0];
  } catch (err) {
    throw new Error(`${setting} ${quote(address)}: ${(err as Error).message}`, { cause: err });
  }
}

function isPlainURL(text: string): boolean {
  const url = URL.parse(text);
  return url !== null && ["http:", "https:"].includes(url.protocol) && /^https?:\/\/[^/?#@]/i.test(text) && url.username === "" && url.password === "" && !/^[^/]*\/\/[^/?#]*@/.test(text);
}

// The settings kman picks when it sets itself up.
export type FirstConfig = Pick<Config, "data_dir" | "key_source" | "master_key_file" | "proxy_listen" | "admin_listen" | "allow_plain_http"> & {
  trusted_proxies?: string[];
};

export const fullConfig = (first: FirstConfig): Config => ({ ...parseYAML("", shape), ...first });

export function configText({ master_key_file, allow_plain_http, trusted_proxies, ...always }: FirstConfig): string {
  const { data_dir, key_source, ...listeners } = always;
  const fields = {
    data_dir, key_source, ...(master_key_file && { master_key_file }), ...listeners, ...(allow_plain_http && { allow_plain_http }),
    ...(trusted_proxies?.length && { trusted_proxies }),
  };
  return `# kman configuration. kman serve reads it once, at startup.\n${stringify(fields, { lineWidth: 0, singleQuote: true })}`;
}
