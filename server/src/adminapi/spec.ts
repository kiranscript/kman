// The contract of every admin API endpoint, with no Node imports so the server, OpenAPI generator, dashboard, and tests
// share one definition.
import { int64, object, oneOf, string, type AnySchema, type Fields, type ObjectSchema } from "../admin/schema.ts";
import * as s from "../admin/schemas.ts";

export const prefix = "/admin/v1" as const;
export const documentPath = "/openapi.json" as const;

// The body of every error.
export const ErrorDetail = object("Error", {
  code: oneOf("invalid", "not_found", "conflict", "unauthorized", "internal"),
  message: string,
});
export const ErrorResponse = object("ErrorResponse", { error: ErrorDetail });

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Shape = ObjectSchema<Fields>;

type BaseEndpoint<M extends Method = Method, P extends string = string, ID extends string = string> = {
  readonly method: M;
  readonly path: P;
  readonly id: ID;
  readonly summary: string;
  readonly params?: Shape;
  readonly query?: Shape;
  readonly body?: Shape;
};

export type AnswerEndpoint<M extends Method = Method, P extends string = string, ID extends string = string> = BaseEndpoint<M, P, ID> & {
  readonly kind: "json";
  readonly status?: 200 | 201;
  readonly response: AnySchema;
};

export type StreamEndpoint<M extends Method = Method, P extends string = string, ID extends string = string> = BaseEndpoint<M, P, ID> & {
  readonly kind: "stream";
  readonly message: AnySchema;
};

export type DownloadEndpoint<M extends Method = Method, P extends string = string, ID extends string = string> = BaseEndpoint<M, P, ID> & {
  readonly kind: "download";
};

export type Endpoint = AnswerEndpoint | StreamEndpoint | DownloadEndpoint;

const endpoint = <const D extends Omit<AnswerEndpoint, "kind">>(def: D): D & { readonly kind: "json" } => ({ kind: "json", ...def });
const streamEndpoint = <const D extends Omit<StreamEndpoint, "kind">>(def: D): D & { readonly kind: "stream" } => ({ kind: "stream", ...def });
const downloadEndpoint = <const D extends Omit<DownloadEndpoint, "kind">>(def: D): D & { readonly kind: "download" } => ({ kind: "download", ...def });

export const canaryParams = object("CanaryRef", { id: string.doc("The canary's key id.") });
export const channelParams = object("ChannelRef", { ref: string.doc("The channel's name or id.") });
export const credentialParams = object("CredentialRef", { ref: string.doc("The credential's name or id.") });
export const incidentParams = object("IncidentRef", { id: int64.doc("The incident's id.") });
export const keyParams = object("KeyRef", { id: string.doc("The key id.") });
export const policyPreviewParams = object("PolicyPreviewKey", { id: string }); // which the document says nothing of
export const tokenParams = object("AdminTokenName", { name: string.doc("The admin token's name.") });
export const upstreamParams = object("UpstreamRef", { ref: string.doc("The upstream's name or id.") });

export const endpoints = {
  // Audit
  listAudit: endpoint({
    method: "GET",
    path: "/audit",
    id: "listAudit",
    summary: "Read a page of the audit log, oldest entry first, narrowed by actor or action",
    query: s.AuditQuery,
    response: s.AuditPage,
  }),
  listAuditNames: endpoint({
    method: "GET",
    path: "/audit/names",
    id: "listAuditNames",
    summary: "List every actor and action the audit log holds",
    response: s.AuditNames,
  }),

  // Canaries
  listCanaries: endpoint({
    method: "GET",
    path: "/canaries",
    id: "listCanaries",
    summary:
      "List every canary, with where it was planted, whether it has fired and when it last did, and where its last use came from; the address is left out unless the expose_client_addresses setting is on",
    response: s.CanaryList,
  }),
  createCanary: endpoint({
    method: "POST",
    path: "/canaries",
    id: "createCanary",
    summary:
      "Make a canary: a key in the standard format with no credential, which forwards nothing and raises a critical alert when used. Its secret and the snippet to plant are returned only this once",
    status: 201,
    body: s.CreateCanaryRequest,
    response: s.CreatedCanary,
  }),
  getCanary: endpoint({
    method: "GET",
    path: "/canaries/{id}",
    id: "getCanary",
    summary: "Read one canary, by key id",
    params: canaryParams,
    response: s.Canary,
  }),
  updateCanary: endpoint({
    method: "PATCH",
    path: "/canaries/{id}",
    id: "updateCanary",
    summary: "Change where a canary was planted, its tags and its ignore list",
    params: canaryParams,
    body: s.CanaryUpdate,
    response: s.Canary,
  }),
  resetCanary: endpoint({
    method: "POST",
    path: "/canaries/{id}/reset",
    id: "resetCanary",
    summary: "Arm a fired canary again, so its next use alerts; what it recorded stays",
    params: canaryParams,
    response: s.Canary,
  }),

  // Channels
  listChannels: endpoint({
    method: "GET",
    path: "/channels",
    id: "listChannels",
    summary: "List the alert channels, with what each one's outbox holds, never their addresses",
    response: s.ChannelList,
  }),
  addChannel: endpoint({
    method: "POST",
    path: "/channels",
    id: "addChannel",
    summary: "Add a Slack or signed-webhook alert channel; a webhook's signing secret is returned only this once",
    status: 201,
    body: s.AddChannelRequest,
    response: s.CreatedChannel,
  }),
  testChannel: endpoint({
    method: "POST",
    path: "/channels/{ref}/test",
    id: "testChannel",
    summary: "Send a test alert to a channel now and say whether it arrived",
    params: channelParams,
    response: s.ChannelTestResult,
  }),
  removeChannel: endpoint({
    method: "DELETE",
    path: "/channels/{ref}",
    id: "removeChannel",
    summary: "Tell an alert channel it is being removed, remove it and give up the alerts still waiting for it",
    params: channelParams,
    response: s.Channel,
  }),

  // Credentials
  addCredential: endpoint({
    method: "POST",
    path: "/credentials",
    id: "addCredential",
    summary: "Seal a secret as a credential on an upstream; it is never shown again",
    status: 201,
    body: s.AddCredentialRequest,
    response: s.Credential,
  }),
  updateCredential: endpoint({
    method: "PATCH",
    path: "/credentials/{ref}",
    id: "updateCredential",
    summary: "Rename a credential or replace its secret",
    params: credentialParams,
    body: s.CredentialUpdate,
    response: s.Credential,
  }),
  removeCredential: endpoint({
    method: "DELETE",
    path: "/credentials/{ref}",
    id: "removeCredential",
    summary: "Delete a credential and wipe its secret; refused while a virtual key that is not revoked depends on it",
    params: credentialParams,
    response: s.Credential,
  }),
  compromiseCredential: endpoint({
    method: "POST",
    path: "/credentials/{ref}/compromise",
    id: "compromiseCredential",
    summary: "Replace a leaked credential's secret and rotate every virtual key on it, with no grace, in one step; the new key secrets are returned only this once",
    params: credentialParams,
    body: s.CompromiseCredentialRequest,
    response: s.CompromisedCredential,
  }),

  // Events
  listEvents: endpoint({
    method: "GET",
    path: "/events",
    id: "listEvents",
    summary:
      "List stored events, newest first: which key, from where, by what client, what operation, the status and any refusal code, never content; filtered by key, kind, refusal code and time, and paged. A client address is left out unless the expose_client_addresses setting is on",
    query: s.EventQuery,
    response: s.EventPage,
  }),
  streamEvents: streamEndpoint({
    method: "GET",
    path: "/events/stream",
    id: "streamEvents",
    summary: "Follow new events as they happen, as server-sent events, with the filters of the list. A client that cannot keep up loses events and is told how many",
    query: s.EventStreamQuery,
    message: s.Event,
  }),

  // Exposure
  getExposure: endpoint({
    method: "GET",
    path: "/exposure",
    id: "getExposure",
    summary: "List the keys that work now and would be easy to abuse: open to every address, never expiring, or unused for 30 days, each with its recommended remediation",
    response: s.Exposure,
  }),

  // Incidents
  listIncidents: endpoint({
    method: "GET",
    path: "/incidents",
    id: "listIncidents",
    summary:
      "List incidents, newest first: the open case for each key whose rules fired, with its state, severity, rules and how many detections it has; filtered by open, and key, and paged",
    query: s.IncidentQuery,
    response: s.IncidentList,
  }),
  getIncident: endpoint({
    method: "GET",
    path: "/incidents/{id}",
    id: "getIncident",
    summary:
      "Read one incident with its detections and the actions taken on it, which are its timeline, and the places it saw that this was me could add as known sources. A client address or network in the evidence is left out unless the expose_client_addresses setting is on",
    params: incidentParams,
    response: s.IncidentDetail,
  }),
  acknowledgeIncident: endpoint({
    method: "POST",
    path: "/incidents/{id}/acknowledge",
    id: "acknowledgeIncident",
    summary: "Acknowledge an incident: its repeats stop alerting, and an escalation still alerts",
    params: incidentParams,
    response: s.Incident,
  }),
  resolveIncident: endpoint({
    method: "POST",
    path: "/incidents/{id}/resolve",
    id: "resolveIncident",
    summary: "Resolve an incident as confirmed (the default) or false_positive",
    params: incidentParams,
    body: s.ResolveIncidentRequest,
    response: s.Incident,
  }),
  thisWasMe: endpoint({
    method: "POST",
    path: "/incidents/{id}/this-was-me",
    id: "thisWasMe",
    summary: "Resolve an incident as a false positive and, if asked, add the places it saw as known sources, for its key or for every key. Never for a canary",
    params: incidentParams,
    body: s.ThisWasMeRequest,
    response: s.ThisWasMeResult,
  }),

  // Keys
  listKeys: endpoint({
    method: "GET",
    path: "/keys",
    id: "listKeys",
    summary: "List every virtual key, or the one with a name, never their secrets",
    query: s.KeyQuery,
    response: s.KeyList,
  }),
  createKey: endpoint({
    method: "POST",
    path: "/keys",
    id: "createKey",
    summary: "Create a virtual key on an upstream; its secret is returned only this once",
    status: 201,
    body: s.CreateKeyRequest,
    response: s.CreatedKey,
  }),
  getKey: endpoint({
    method: "GET",
    path: "/keys/{id}",
    id: "getKey",
    summary: "Read one virtual key, by key id",
    params: keyParams,
    response: s.Key,
  }),
  updateKey: endpoint({
    method: "PATCH",
    path: "/keys/{id}",
    id: "updateKey",
    summary: "Change a virtual key's name, note, tags, expiry or policy",
    params: keyParams,
    body: s.KeyUpdate,
    response: s.Key,
  }),
  disableKey: endpoint({
    method: "POST",
    path: "/keys/{id}/disable",
    id: "disableKey",
    summary: "Stop a virtual key from the next request until it is enabled again",
    params: keyParams,
    body: s.ContainKeyRequest,
    response: s.Key,
  }),
  enableKey: endpoint({
    method: "POST",
    path: "/keys/{id}/enable",
    id: "enableKey",
    summary: "Let a disabled virtual key work again; a revoked key cannot be enabled",
    params: keyParams,
    response: s.Key,
  }),
  revokeKey: endpoint({
    method: "POST",
    path: "/keys/{id}/revoke",
    id: "revokeKey",
    summary: "End a virtual key for good, from the next request; it cannot be undone",
    params: keyParams,
    body: s.ContainKeyRequest,
    response: s.Key,
  }),
  listKeyPlaces: endpoint({
    method: "GET",
    path: "/keys/{id}/places",
    id: "listKeyPlaces",
    summary:
      "List where a virtual key has been used from: each country, AS and network, and each client (the User-Agent reduced to a product and major version) that used it, with when it was first and last seen and how many requests were forwarded and refused",
    params: keyParams,
    query: s.PlaceQuery,
    response: s.KeyPlaces,
  }),
  getKeyClients: endpoint({
    method: "GET",
    path: "/keys/{id}/clients",
    id: "getKeyClients",
    summary: "List the client addresses a virtual key was used from, grouped, from the events kept; refused unless the expose_client_addresses setting is on",
    params: keyParams,
    response: s.KeyClients,
  }),
  listKeyCallers: endpoint({
    method: "GET",
    path: "/keys/{id}/callers",
    id: "listKeyCallers",
    summary:
      "List who called a virtual key in the last 7 days, from the events kept: each client, country and AS, with how many requests were forwarded and refused and which known sources name it. A client address is left out unless the expose_client_addresses setting is on",
    params: keyParams,
    response: s.KeyCallers,
  }),
  previewKeyPolicy: endpoint({
    method: "POST",
    path: "/keys/{id}/policy-preview",
    id: "previewKeyPolicy",
    summary: "Say which of the requests a virtual key was forwarded in the last 7 days a policy would refuse and its own does not; changes nothing",
    params: policyPreviewParams,
    body: s.PolicyPreviewRequest,
    response: s.PolicyPreview,
  }),
  listKeyRotations: endpoint({
    method: "GET",
    path: "/keys/{id}/rotations",
    id: "listKeyRotations",
    summary: "List a virtual key's rotations from the audit log, newest first: who rotated it, the grace period, and when each old secret stopped working",
    params: keyParams,
    response: s.KeyRotations,
  }),
  rotateKey: endpoint({
    method: "POST",
    path: "/keys/{id}/rotate",
    id: "rotateKey",
    summary: "Replace a virtual key's secret and keep the key; the new secret is returned only this once",
    params: keyParams,
    body: s.RotateKeyRequest,
    response: s.RotatedKey,
  }),

  // Known sources
  listKnownSources: endpoint({
    method: "GET",
    path: "/known-sources",
    id: "listKnownSources",
    summary: "List the known sources: labelled networks, countries, ASNs and clients the operator says are legitimate, for every key or one. They never silence a canary",
    query: s.KnownSourceQuery,
    response: s.KnownSourceList,
  }),
  addKnownSource: endpoint({
    method: "POST",
    path: "/known-sources",
    id: "addKnownSource",
    summary: "Add a known source: a labelled CIDR, country, ASN or client, for every key or one",
    status: 201,
    body: s.AddKnownSourceRequest,
    response: s.KnownSource,
  }),
  removeKnownSource: endpoint({
    method: "DELETE",
    path: "/known-sources/{id}",
    id: "removeKnownSource",
    summary: "Remove a known source",
    params: s.KnownSourceRef,
    response: s.KnownSource,
  }),

  // Maintenance
  createBackup: downloadEndpoint({
    method: "POST",
    path: "/backup",
    id: "createBackup",
    summary: "Download a consistent copy of the database, made while kman runs; it holds ciphertext only, so it opens only with the master key",
  }),
  pruneData: endpoint({
    method: "POST",
    path: "/prune",
    id: "pruneData",
    summary: "Delete events, hourly usage and delivered alerts older than a date, and with audit_log the audit log's entries too; the prune is audited",
    body: s.PruneRequest,
    response: s.PruneResult,
  }),
  getUpdateStatus: endpoint({
    method: "GET",
    path: "/update",
    id: "getUpdateStatus",
    summary: "Say whether a newer kman release is known; only an install with update_check on ever asks",
    response: s.UpdateStatus,
  }),

  // Prices
  listPrices: endpoint({
    method: "GET",
    path: "/prices",
    id: "listPrices",
    summary: "List the built-in price table, how old it is, and the price overrides",
    query: s.PriceQuery,
    response: s.PriceList,
  }),
  getPriceDataStatus: endpoint({
    method: "GET",
    path: "/prices/status",
    id: "getPriceDataStatus",
    summary: "Say how old the built-in price table is, and whether to upgrade",
    response: s.PriceDataStatus,
  }),
  setPriceOverride: endpoint({
    method: "PUT",
    path: "/price-overrides",
    id: "setPriceOverride",
    summary: "Set a price override, install-wide or on one upstream; it wins over the built-in entries until removed",
    body: s.PriceOverrideSet,
    response: s.PriceOverride,
  }),
  removePriceOverride: endpoint({
    method: "DELETE",
    path: "/price-overrides",
    id: "removePriceOverride",
    summary: "Remove a price override",
    query: s.PriceOverrideRef,
    response: s.PriceOverride,
  }),
  importPriceOverrides: endpoint({
    method: "POST",
    path: "/price-overrides/import",
    id: "importPriceOverrides",
    summary: "Set many price overrides, all or none",
    body: s.PriceOverrideImport,
    response: s.PriceOverrideImportResult,
  }),

  // Settings
  getSettings: endpoint({
    method: "GET",
    path: "/settings",
    id: "getSettings",
    summary: "Read the install's settings",
    response: s.Settings,
  }),
  updateSettings: endpoint({
    method: "PATCH",
    path: "/settings",
    id: "updateSettings",
    summary: "Change some settings; each change is audited",
    body: s.SettingsUpdate,
    response: s.Settings,
  }),

  // Tokens
  whoami: endpoint({
    method: "GET",
    path: "/whoami",
    id: "whoami",
    summary: "Name the admin token this request is made with",
    response: s.Whoami,
  }),
  listAdminTokens: endpoint({
    method: "GET",
    path: "/admin-tokens",
    id: "listAdminTokens",
    summary: "List every admin token, live or revoked",
    response: s.AdminTokenList,
  }),
  createAdminToken: endpoint({
    method: "POST",
    path: "/admin-tokens",
    id: "createAdminToken",
    summary: "Create a named admin token; its secret is returned only this once",
    status: 201,
    body: s.CreateAdminTokenRequest,
    response: s.CreatedAdminToken,
  }),
  rotateAdminToken: endpoint({
    method: "POST",
    path: "/admin-tokens/{name}/rotate",
    id: "rotateAdminToken",
    summary: "Give an admin token a new secret; the old one stops working at once",
    params: tokenParams,
    response: s.CreatedAdminToken,
  }),
  revokeAdminToken: endpoint({
    method: "POST",
    path: "/admin-tokens/{name}/revoke",
    id: "revokeAdminToken",
    summary: "Revoke an admin token; the install's last live token cannot be revoked",
    params: tokenParams,
    response: s.AdminToken,
  }),

  // Upstreams
  listPresets: endpoint({
    method: "GET",
    path: "/presets",
    id: "listPresets",
    summary: "List the presets an upstream can be added from",
    response: s.PresetList,
  }),
  listUpstreams: endpoint({
    method: "GET",
    path: "/upstreams",
    id: "listUpstreams",
    summary: "List every upstream with its credentials, never their secrets",
    response: s.UpstreamList,
  }),
  addUpstream: endpoint({
    method: "POST",
    path: "/upstreams",
    id: "addUpstream",
    summary: "Add an upstream, copying a preset or built from the settings",
    status: 201,
    body: s.AddUpstreamRequest,
    response: s.Upstream,
  }),
  getUpstream: endpoint({
    method: "GET",
    path: "/upstreams/{ref}",
    id: "getUpstream",
    summary: "Read one upstream, by name or id",
    params: upstreamParams,
    response: s.Upstream,
  }),
  updateUpstream: endpoint({
    method: "PATCH",
    path: "/upstreams/{ref}",
    id: "updateUpstream",
    summary: "Change some of an upstream's settings",
    params: upstreamParams,
    body: s.UpstreamUpdate,
    response: s.Upstream,
  }),
  removeUpstream: endpoint({
    method: "DELETE",
    path: "/upstreams/{ref}",
    id: "removeUpstream",
    summary: "Delete an upstream, its credentials and its price overrides; refused while a virtual key that is not revoked depends on one",
    params: upstreamParams,
    response: s.Upstream,
  }),
  planUpstreamSync: endpoint({
    method: "GET",
    path: "/upstreams/{ref}/sync",
    id: "planUpstreamSync",
    summary: "Show how an upstream differs from a newer version of its preset, changing nothing",
    params: upstreamParams,
    response: s.UpstreamSyncPlan,
  }),
  syncUpstream: endpoint({
    method: "POST",
    path: "/upstreams/{ref}/sync",
    id: "syncUpstream",
    summary: "Apply a sync plan; refused if the upstream or the preset has moved since",
    params: upstreamParams,
    body: s.UpstreamSyncRequest,
    response: s.Upstream,
  }),

  // Usage
  getUsage: endpoint({
    method: "GET",
    path: "/usage",
    id: "getUsage",
    summary: "Aggregated spend and request counts by day or hour, install-wide or for one virtual key, backed by usage_hourly and spend_daily",
    query: s.UsageQuery,
    response: s.UsageSeries,
  }),
};

export const endpointList: readonly Endpoint[] = Object.values(endpoints);
