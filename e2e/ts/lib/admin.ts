// A client of kman's admin API, /admin/v1. Its types come from the published
// OpenAPI document, through the dashboard's generated file; only types do.
import assert from "node:assert/strict";
import type { components } from "../../../web/src/api/generated.ts";
import { EventStream } from "./events.ts";
import { open, send, type Answer } from "./http.ts";
import type { Sink } from "./sink.ts";
import { eventually } from "./wait.ts";
import type { IncomingMessage } from "node:http";

export type Schemas = components["schemas"];

/** The credential every test's upstream has. It must never show anywhere but upstream. */
export const sentinel = "sk-live-e2e-sentinel-0123456789abcdefWXYZ";

/** An error the admin API answered with. */
export class AdminError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Checks that call fails with this admin API error code and a message holding every part. */
export async function wantAdminError(call: Promise<unknown>, code: string, ...parts: string[]): Promise<void> {
  await assert.rejects(call, (err) => {
    assert.ok(err instanceof AdminError, `want an admin API error, got ${String(err)}`);
    assert.equal(err.code, code, err.message);
    for (const part of parts) assert.ok(err.message.includes(part), `the message ${JSON.stringify(err.message)} lacks ${JSON.stringify(part)}`);
    return true;
  });
}

type Query = Record<string, string | number | boolean | undefined>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Reply<Name extends keyof Schemas> = Promise<Schemas[Name]>;

const seg = encodeURIComponent;

export class AdminClient {
  readonly addr: string;
  readonly token: string;

  /** addr is a host:port or unix:<path>. */
  constructor(addr: string, token: string) {
    this.addr = addr;
    this.token = token;
  }

  withToken(token: string): AdminClient {
    return new AdminClient(this.addr, token);
  }

  #headers(accept: string, body?: unknown): Record<string, string> {
    const headers: Record<string, string> = { Accept: accept, "Accept-Encoding": "identity" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return headers;
  }

  #path(path: string, query: Query): string {
    const set = Object.entries(query).filter(([, v]) => v !== undefined);
    const text = new URLSearchParams(set.map(([k, v]) => [k, String(v)])).toString();
    return `/admin/v1${path}${text && `?${text}`}`;
  }

  /** Sends one request and returns the answer, whatever its status. */
  raw(method: Method, path: string, { query = {}, body }: { query?: Query; body?: unknown } = {}): Promise<Answer> {
    return send(this.addr, this.#path(path, query), {
      method,
      headers: this.#headers("application/json", body),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Sends one request and returns the decoded answer. An error status throws an AdminError. */
  async call<R>(method: Method, path: string, options: { query?: Query; body?: unknown } = {}): Promise<R> {
    const answer = await this.raw(method, path, options);
    if (answer.status >= 300) throw this.#error(`${method} ${path}`, answer.status, answer.body);
    return JSON.parse(answer.body) as R;
  }

  #error(call: string, status: number, body: string): AdminError {
    let error: Partial<Schemas["Error"]> = {};
    try {
      error = (JSON.parse(body) as Schemas["ErrorResponse"]).error;
    } catch {
      // Not the API's error: reported as it came.
    }
    return new AdminError(status, error.code ?? "", error.message ?? `${call} answered ${status}: ${body}`);
  }

  /** Opens an answer that is read as it arrives: the event stream, a backup. */
  open(method: Method, path: string, accept: string, query: Query = {}): Promise<IncomingMessage> {
    return open(this.addr, this.#path(path, query), { method, headers: this.#headers(accept) });
  }

  /** open, whose answer must not be an error. */
  async #opened(method: Method, path: string, accept: string, query: Query = {}): Promise<IncomingMessage> {
    const res = await this.open(method, path, accept, query);
    if (res.statusCode! < 300) return res;
    throw this.#error(`${method} ${path}`, res.statusCode!, Buffer.concat((await res.toArray()) as Buffer[]).toString("utf8"));
  }

  whoami(): Reply<"Whoami"> {
    return this.call("GET", "/whoami");
  }

  // Admin tokens, settings and the audit log.
  createAdminToken(name: string): Reply<"CreatedAdminToken"> {
    return this.call("POST", "/admin-tokens", { body: { name } });
  }
  listAdminTokens(): Reply<"AdminTokenList"> {
    return this.call("GET", "/admin-tokens");
  }
  rotateAdminToken(name: string): Reply<"CreatedAdminToken"> {
    return this.call("POST", `/admin-tokens/${seg(name)}/rotate`);
  }
  revokeAdminToken(name: string): Reply<"AdminToken"> {
    return this.call("POST", `/admin-tokens/${seg(name)}/revoke`);
  }
  settings(): Reply<"Settings"> {
    return this.call("GET", "/settings");
  }
  updateSettings(body: Schemas["SettingsUpdate"]): Reply<"Settings"> {
    return this.call("PATCH", "/settings", { body });
  }
  audit(query: { after?: number; before?: number; limit?: number; latest?: boolean; actor?: string; action?: string } = {}): Reply<"AuditPage"> {
    return this.call("GET", "/audit", { query });
  }

  // Upstreams, credentials and prices.
  addUpstream(body: Schemas["AddUpstreamRequest"]): Reply<"Upstream"> {
    return this.call("POST", "/upstreams", { body });
  }
  /** Adds the openai preset, with a credential. */
  addOpenAI(secret = sentinel): Reply<"Upstream"> {
    return this.addUpstream({ name: "openai", preset: "openai", credential: { secret } });
  }
  /** Adds an upstream on plain HTTP that allows every path, with sentinel as its credential. */
  addPlainUpstream(name: string, host: string, port: number, settings: Partial<Schemas["AddUpstreamRequest"]> = {}): Reply<"Upstream"> {
    return this.addUpstream({ ...settings, name, host, port, tls: false, path_allowlist: ["* /**"], credential: { secret: sentinel } });
  }
  getUpstream(ref: string): Reply<"Upstream"> {
    return this.call("GET", `/upstreams/${seg(ref)}`);
  }
  updateUpstream(ref: string, body: Schemas["UpstreamUpdate"]): Reply<"Upstream"> {
    return this.call("PATCH", `/upstreams/${seg(ref)}`, { body });
  }
  removeUpstream(ref: string): Reply<"Upstream"> {
    return this.call("DELETE", `/upstreams/${seg(ref)}`);
  }
  addCredential(body: Schemas["AddCredentialRequest"]): Reply<"Credential"> {
    return this.call("POST", "/credentials", { body });
  }
  listPresets(): Reply<"PresetList"> {
    return this.call("GET", "/presets");
  }
  listPrices(query: { preset?: string; model?: string } = {}): Reply<"PriceList"> {
    return this.call("GET", "/prices", { query });
  }
  priceDataStatus(): Reply<"PriceDataStatus"> {
    return this.call("GET", "/prices/status");
  }
  setPriceOverride(body: Schemas["PriceOverrideSet"]): Reply<"PriceOverride"> {
    return this.call("PUT", "/price-overrides", { body });
  }
  removePriceOverride(query: { model: string; upstream?: string }): Reply<"PriceOverride"> {
    return this.call("DELETE", "/price-overrides", { query });
  }

  // Virtual keys.
  createKey(body: Schemas["CreateKeyRequest"]): Reply<"CreatedKey"> {
    return this.call("POST", "/keys", { body });
  }
  listKeys(query: { name?: string } = {}): Reply<"KeyList"> {
    return this.call("GET", "/keys", { query });
  }
  getKey(id: string): Reply<"Key"> {
    return this.call("GET", `/keys/${seg(id)}`);
  }
  updateKey(id: string, body: Schemas["KeyUpdate"]): Reply<"Key"> {
    return this.call("PATCH", `/keys/${seg(id)}`, { body });
  }
  disableKey(id: string, body: Schemas["ContainKeyRequest"] = {}): Reply<"Key"> {
    return this.call("POST", `/keys/${seg(id)}/disable`, { body });
  }
  enableKey(id: string): Reply<"Key"> {
    return this.call("POST", `/keys/${seg(id)}/enable`);
  }
  revokeKey(id: string, body: Schemas["ContainKeyRequest"] = {}): Reply<"Key"> {
    return this.call("POST", `/keys/${seg(id)}/revoke`, { body });
  }
  rotateKey(id: string, body: Schemas["RotateKeyRequest"]): Reply<"RotatedKey"> {
    return this.call("POST", `/keys/${seg(id)}/rotate`, { body });
  }
  previewKeyPolicy(id: string, policy: unknown): Reply<"PolicyPreview"> {
    return this.call("POST", `/keys/${seg(id)}/policy-preview`, { body: { policy } });
  }
  places(id: string, query: { kind?: string } = {}): Reply<"KeyPlaces"> {
    return this.call("GET", `/keys/${seg(id)}/places`, { query });
  }
  /** Waits for value to become one of the key's places of this kind. Events reach the store every 5 seconds. */
  async waitPlace(id: string, kind: string, value: string): Promise<void> {
    let places: Schemas["Place"][] = [];
    await eventually(
      async () => {
        ({ places } = await this.places(id, { kind }));
        return places.find((p) => p.value === value);
      },
      () => `the ${kind} ${value} never became a place of ${id}: ${JSON.stringify(places)}`,
    );
  }

  // Watching: events, canaries, incidents and alert channels.
  events(
    query: { key?: string; kind?: string; code?: string; since?: string; until?: string; before?: number; limit?: number } = {},
  ): Reply<"EventPage"> {
    return this.call("GET", "/events", { query });
  }
  /** Follows the request events from now on: what is sent once this has resolved shows in it. */
  async streamEvents(query: { key?: string; kind?: string; code?: string } = {}): Promise<EventStream> {
    return new EventStream(await this.#opened("GET", "/events/stream", "text/event-stream", query));
  }
  createCanary(body: Schemas["CreateCanaryRequest"]): Reply<"CreatedCanary"> {
    return this.call("POST", "/canaries", { body });
  }
  listCanaries(): Reply<"CanaryList"> {
    return this.call("GET", "/canaries");
  }
  getCanary(id: string): Reply<"Canary"> {
    return this.call("GET", `/canaries/${seg(id)}`);
  }
  updateCanary(id: string, body: Schemas["CanaryUpdate"]): Reply<"Canary"> {
    return this.call("PATCH", `/canaries/${seg(id)}`, { body });
  }
  resetCanary(id: string): Reply<"Canary"> {
    return this.call("POST", `/canaries/${seg(id)}/reset`);
  }
  listIncidents(query: { open?: boolean; key?: string; before?: number; limit?: number } = {}): Reply<"IncidentList"> {
    return this.call("GET", "/incidents", { query });
  }
  getIncident(id: number): Reply<"IncidentDetail"> {
    return this.call("GET", `/incidents/${id}`);
  }
  acknowledgeIncident(id: number): Reply<"Incident"> {
    return this.call("POST", `/incidents/${id}/acknowledge`);
  }
  resolveIncident(id: number, body: Schemas["ResolveIncidentRequest"]): Reply<"Incident"> {
    return this.call("POST", `/incidents/${id}/resolve`, { body });
  }
  /** Waits until the open incidents include one that want accepts, and returns it. */
  async waitIncident(what: string, want: (incident: Schemas["Incident"]) => boolean): Promise<Schemas["Incident"]> {
    let incidents: Schemas["Incident"][] = [];
    return eventually(
      async () => {
        ({ incidents } = await this.listIncidents({ open: true }));
        return incidents.find(want);
      },
      () => `${what}: open incidents = ${JSON.stringify(incidents)}`,
    );
  }
  addChannel(body: Schemas["AddChannelRequest"]): Reply<"CreatedChannel"> {
    return this.call("POST", "/channels", { body });
  }
  /** Adds sink as a webhook taking every severity, and returns its signing secret. Its address holds TOKEN-<name>. */
  async addWebhook(name: string, sink: Sink): Promise<string> {
    const { signing_secret } = await this.addChannel({ name, kind: "webhook", url: `${sink.url}/in/TOKEN-${name}`, min_severity: "low" });
    assert.ok(signing_secret, `the channel ${name} has no signing secret`);
    return signing_secret;
  }
  listChannels(): Reply<"ChannelList"> {
    return this.call("GET", "/channels");
  }
  testChannel(ref: string): Reply<"ChannelTestResult"> {
    return this.call("POST", `/channels/${seg(ref)}/test`);
  }

  // Maintenance.
  /** A backup, whole. */
  async backup(): Promise<Buffer> {
    const res = await this.#opened("POST", "/backup", "application/octet-stream");
    return Buffer.concat((await res.toArray()) as Buffer[]);
  }
  exposure(): Reply<"Exposure"> {
    return this.call("GET", "/exposure");
  }
  prune(body: Schemas["PruneRequest"]): Reply<"PruneResult"> {
    return this.call("POST", "/prune", { body });
  }
  updateStatus(): Reply<"UpdateStatus"> {
    return this.call("GET", "/update");
  }
}
