// The admin API's schemas, kept together with no Node imports so the server, dashboard, and tests share one definition.
import { amount, array, boolean, int, int64, json, object, secret, string, time } from "./schema.ts";

// Which GeoIP databases kman has loaded. Without one a request's country or network operator is not known, which the tables
// of where requests came from say, instead of leaving a blank unexplained.
export const GeoIP = object("GeoIP", {
  country: boolean.doc("A country database is loaded: requests are given a country."),
  asn: boolean.doc("An ASN database is loaded: requests are given an autonomous system number and its organisation."),
});

export const AuditEntry = object("AuditEntry", {
  id: int64.doc("Rising with each entry; the cursor for paging."),
  time,
  actor: string.doc("Who made the change: an admin token's name, or system:<what> for kman itself."),
  action: string.doc("Such as admin_token.create or settings.set."),
  target_kind: string,
  target_id: string,
  incident_id: int64.omitempty,
  before: json.omitempty.doc("The target before the change, where the action records it. Never a secret."),
  after: json.omitempty.doc("The target after the change, where the action records it. Never a secret."),
  client_ip: string.omitempty,
});

export const AuditQuery = object("AuditQuery", {
  after: int64.doc("Return the entries after this id, from the start of the log when 0."),
  limit: int.doc("The most entries to return, 1 to 1000. Default 100."),
  latest: boolean.doc("Return the newest entries instead. after must then be 0."),
  before: int64.doc("Return the newest entries older than the one with this id: the first of the page before. after must then be 0."),
  actor: string.doc("Only entries by this actor, matched whole: an admin token's name, or system:<what>."),
  action: string.doc("Only entries of this action, matched whole, such as key.rotate."),
});

export const AuditPage = object("AuditPage", {
  entries: array(AuditEntry),
  more: boolean.doc("Whether the log holds more entries that match beyond this page: after it, or before it with latest or before."),
});

export const AuditNames = object("AuditNames", {
  actors: array(string).doc("Every actor with an entry, in order."),
  actions: array(string).doc("Every action with an entry, in order."),
});

export const BrowserSession = object("BrowserSession", {
  id: string,
  created_at: time,
  last_used_at: time,
  idle_until: time,
  expires_at: time,
  remembered: boolean,
  elevated_until: time.optional, // when the password was last confirmed, plus five minutes
  client: string,
  client_ip: string,
  current: boolean.omitempty,
});

export const BrowserSessionList = object("BrowserSessionList", { sessions: array(BrowserSession) });

export const CanaryOrigin = object("CanaryOrigin", {
  address: string.omitempty.doc("The client address. Left out unless the expose_client_addresses setting is on."),
  address_withheld: boolean.omitempty.doc("There is an address, which is left out because expose_client_addresses is off."),
  country: string.omitempty.doc("An ISO 3166-1 alpha-2 code, when a GeoIP database names one."),
  asn: int64.omitempty,
  as_org: string.omitempty.doc("The organisation the ASN belongs to, when the ASN database names one."),
  client: string.omitempty.doc("What called: the User-Agent reduced to a product and major version, such as curl/8, or none."),
});

export const Canary = object("Canary", {
  id: string.doc("The key id: the non-secret handle inside the canary's key, and how this API addresses it. It is the id the canary's alerts and its events name."),
  name: string.omitempty.doc("An optional label, unique among keys not revoked."),
  planted: string.doc("Where it was planted, in the operator's words: what an alert says so that the leak can be found."),
  tags: array(string),
  state: string.doc(
    "armed: its next use raises an alert. fired: it was used since it was armed, so more uses count and only now and then alert again, until it is reset. revoked: it is over and answers key_revoked.",
  ),
  ignore: array(string).doc("Addresses and networks whose use does not fire it, such as the operator's own scanners. The use is still an event."),
  created_at: time,
  armed_at: time.doc("When it was made or last reset."),
  fired_at: time.optional.doc("The first use since it was armed. Absent while it is armed."),
  last_fired_at: time.optional.doc("The last use. A reset keeps it."),
  fires: int64.doc("How many uses were counted since the canary was made, from addresses not on its ignore list."),
  last_use: CanaryOrigin.optional.doc("Where the last use came from."),
});

export const CreateCanaryRequest = object("CreateCanaryRequest", {
  name: string.omitempty.doc("An optional label: 1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit, unique among keys not revoked. It stays out of the snippet."),
  planted: string.doc("Where it will be planted: 1 to 200 characters, with no control characters. An alert names it."),
  format: string.omitempty.doc("The snippet to plant: env (a .env line), mcp (an MCP server config's env block), shell (an export line) or ci (a gh secret set command). Defaults to env."),
  var: string.omitempty.doc("The variable the snippet sets, such as OPENAI_API_KEY (the default). A thief finds a key by the name it is under."),
  base_url: string.omitempty.doc("kman's proxy URL, as an app would be told it. When given, the snippet sets the variable's base URL too, so a thief who finds the snippet alone can reach kman with it."),
  tags: array(string).omitempty.doc("At most 32 labels of a-z, 0-9, '.', '_', ':' and '-'."),
  ignore: array(string).omitempty.doc("Addresses and networks (CIDR) whose use does not fire the canary. At most 100, none wider than an IPv4 /16 or an IPv6 /32."),
});

export const CreatedCanary = object("CreatedCanary", {
  canary: Canary,
  secret: string.doc("The canary's key (kmn_...), in the standard format: nothing in it says it is a canary. kman keeps only its hash, so it is shown only this once."),
  format: string.doc("The format of the snippet."),
  snippet: string.doc("What to plant, in the format asked for. It holds the secret, so it is shown only this once, and it says nothing of what it is: not the canary's name, where it is planted, or its tags."),
});

export const CanaryList = object("CanaryList", {
  canaries: array(Canary),
  proxy_url: string.omitempty.doc(
    "The running proxy origin as reached from the server host, including its bound port: where a new canary's base_url starts, if the address is one a thief could reach. Absent when the proxy is not listening.",
  ),
});

export const CanaryUpdate = object("CanaryUpdate", {
  planted: string.optional.doc("A new place it was planted."),
  tags: array(string).optional.doc("The new tags, which replace the old ones."),
  ignore: array(string).optional.doc("The new ignore list, which replaces the old one; empty clears it."),
});

export const Channel = object("Channel", {
  id: string,
  name: string,
  kind: string.doc("slack or webhook."),
  host: string.doc("The host of its address, which is all of the address that is shown."),
  min_severity: string.doc("The lowest severity it takes: low, medium, high or critical."),
  lifecycle_alerts: boolean.doc("Whether it also takes spend and lifecycle warnings."),
  created_at: time,
  pending: int.omitempty.doc("How many alerts wait in the outbox for it."),
  failed: int.omitempty.doc("How many alerts were given up on."),
  delivered: int.omitempty.doc("How many alerts it has been sent, until they are pruned."),
  last_error: string.omitempty.doc("Why the latest failed attempt failed. Never the address."),
});

export const ChannelList = object("ChannelList", { channels: array(Channel) });

export const AddChannelRequest = object("AddChannelRequest", {
  name: string.doc("1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit, unique among channels not removed."),
  kind: string.doc("slack or webhook."),
  url: secret.doc("Where alerts go: a Slack incoming-webhook address, or the webhook's. It is https, or http to this machine. kman seals it and never shows it again."),
  min_severity: string.omitempty.doc("The lowest severity the channel takes: low, medium, high or critical. Default medium."),
  lifecycle_alerts: boolean.optional.doc("Whether the channel also takes spend and lifecycle warnings. Default true."),
});

export const CreatedChannel = object("CreatedChannel", {
  channel: Channel,
  signing_secret: string.omitempty.doc("For a webhook, the secret that signs each request (kmwhsec_...), shown only this once. A receiver recomputes the signature with it."),
});

export const ChannelTestResult = object("ChannelTestResult", {
  channel: string.doc("The channel's name."),
  ok: boolean,
  error: string.omitempty.doc("Why the test alert did not arrive. Never the address."),
});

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

// It never holds the secret: nothing does, after it is entered.
export const Credential = object("Credential", {
  id: string,
  name: string,
  upstream_id: string,
  upstream: string.doc("The upstream's name."),
  last4: string.omitempty.doc("The end of the secret, to tell credentials apart. Absent for a secret too short to show any of."),
  created_at: time,
  rotated_at: time.optional.doc("When the secret was last replaced."),
});

const secretDoc = "The real secret. kman seals it and never shows it again. For basic auth without a username, the whole user:password.";

export const AddCredentialRequest = object("AddCredentialRequest", {
  name: string.doc("1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit, unique among credentials not deleted."),
  upstream: string.doc("The upstream's name or id."),
  secret: secret.doc(secretDoc),
});

// The credential that an upstream is added with.
export const NewCredential = object("NewCredential", { name: string.omitempty.doc("Defaults to the upstream's name."), secret: secret.doc(secretDoc) });

export const CredentialUpdate = object("CredentialUpdate", {
  name: string.optional.doc("A new name."),
  secret: secret.optional.doc("A new secret, which overwrites the old one. The credential keeps its id, so virtual keys on it are not touched."),
});

export const Event = object("Event", {
  id: int64.omitempty.doc("The stored event's id, which pages by. Not set on an event from the live stream, which is not stored yet."),
  time,
  kind: string.doc("forwarded: kman sent the request to an upstream, or it was a realtime session. refused: kman answered it itself, with a refusal code."),
  key_id: string.omitempty.doc("The virtual key's id. Empty when the request presented no key that kman could identify."),
  key_name: string.omitempty,
  planted: string.omitempty.doc("For a canary's request, where the canary was planted, in the operator's words. A canary with no name is shown by it."),
  unidentified_key: boolean.omitempty.doc("The request presented no key that kman could identify: a key that does not exist, or none. Many of these from one place is probing."),
  client_address: string.omitempty.doc("The client address: the connection's, or X-Forwarded-For only through trusted_proxies. Left out unless the expose_client_addresses setting is on."),
  client_address_withheld: boolean.omitempty.doc("The event has a client address, which is left out because expose_client_addresses is off."),
  country: string.omitempty.doc("ISO 3166-1 code, from the country database, when there is one that knows the address."),
  asn: int64.omitempty.doc("The autonomous system number, from the ASN database, when there is one that knows the address."),
  asn_label: string.omitempty.doc("The autonomous system's organisation, when the ASN database names one."),
  client: string.omitempty.doc(
    "What made the request: its User-Agent reduced to a product and major version, such as openai-python/3 or curl/8, or none when it sent no User-Agent. Never the header itself. Empty for an event stored before kman recorded it. It is not personal data, so it is always shown.",
  ),
  operation: string.omitempty.doc("The request's method and path, such as POST /v1/chat/completions. Never a query string."),
  model: string.omitempty,
  status: int.omitempty.doc("The status the app was sent."),
  refusal_code: string.omitempty.doc("The error code of a refusal, such as key_disabled or invalid_key."),
});

const eventFilters = {
  key: string.doc("Only events of this key id."),
  kind: string.doc("Only events of this kind: forwarded or refused."),
  code: string.doc("Only events with this refusal code, such as invalid_key."),
};

export const EventStreamQuery = object("EventStreamQuery", eventFilters);

export const EventQuery = object("EventQuery", {
  ...eventFilters,
  since: time.optional.doc("Only events at or after this time (RFC 3339)."),
  until: time.optional.doc("Only events before this time (RFC 3339)."),
  before: int64.doc("Return the events older than the one with this id: the previous page's next_before. From the newest when 0."),
  limit: int.doc("The most events to return, 1 to 1000. Default 100."),
});

export const EventPage = object("EventPage", {
  events: array(Event),
  more: boolean.doc("Whether there are older events that match."),
  next_before: int64.omitempty.doc("The id to send as before for the next, older page. Set when more is true."),
  client_addresses_withheld: boolean.omitempty.doc("Client addresses were left out because expose_client_addresses is off."),
  geoip: GeoIP.doc("Which GeoIP databases kman has. An event has no country or AS when it has none, or when no database holds the address."),
});

export const ExposureFinding = object("ExposureFinding", {
  key_id: string,
  name: string.omitempty,
  rule: string.doc("open_to_every_address, never_expires or unused."),
  message: string,
  last_used_at: time.optional.doc("For unused: the start of the last hour in which the key forwarded a request. Absent if it never has."),
  fix: string.doc("Recommended remediation in the dashboard or via the Admin API. An open key's names the networks the key was used from when expose_client_addresses is on, and otherwise uses a placeholder."),
});

export const Exposure = object("Exposure", {
  findings: array(ExposureFinding),
  keys_checked: int.doc("How many keys were looked at: the keys that work now. A disabled, revoked or expired key cannot be abused, and a canary is meant to be left alone."),
});

export const KnownSource = object("KnownSource", {
  id: int64.doc("A plain integer."),
  scope: string.omitempty.doc("The key id it applies to. Empty: every key."),
  key_name: string.omitempty,
  kind: string.doc("cidr, country, asn or client."),
  value: string.doc("A network in CIDR form, an ISO 3166-1 country code, an AS number without the AS, or a client (a User-Agent reduced to a product and major version, such as curl/8)."),
  label: string.doc("What the operator calls it."),
  created_by: string,
  created_at: time,
});

export const KnownSourceQuery = object("KnownSourceQuery", {
  key: string.doc("Only those that apply to this key, by key id: the install-wide ones and its own."),
});

export const KnownSourceList = object("KnownSourceList", {
  known_sources: array(KnownSource),
});

export const KnownSourceRef = object("KnownSourceRef", {
  id: int64.doc("The known source's id."),
});

export const AddKnownSourceRequest = object("AddKnownSourceRequest", {
  kind: string.doc("cidr, country, asn or client."),
  value: string.doc("cidr: a network no wider than an IPv4 /16 or an IPv6 /32, or one address. country: two capital letters. asn: a number, with or without AS. client: a product and major version as events record it, such as curl/8; none and unknown are refused, since they would silence every request that does not say what it is."),
  label: string.doc("What it is, 1 to 64 characters with no control characters."),
  key: string.omitempty.doc("The key id it applies to. Absent: every key. A canary has none."),
});

export const Incident = object("Incident", {
  id: int64.doc("A plain integer, as alerts and commands name it."),
  key_id: string,
  key_name: string.omitempty,
  planted: string.omitempty.doc("For a canary's incident, where the canary was planted, in the operator's words. A canary with no name is shown by it."),
  state: string.doc("open, acknowledged or resolved."),
  quiet: boolean.omitempty.doc("Nothing has fired for an hour. Display only: the incident is still unresolved, and a new firing on a quiet incident alerts again."),
  severity: string.doc("low, medium, high or critical: the highest of its detections."),
  rules: array(string).doc("The rules that have fired, in the order they first did."),
  detection_count: int64.doc("Every detection raised, repeats included. The detail lists at most 100 of them, every escalation included when there are 100 or fewer."),
  opened_at: time,
  last_fired_at: time,
  acknowledged_at: time.optional,
  acknowledged_by: string.omitempty,
  resolved_at: time.optional,
  resolved_by: string.omitempty.doc("An admin token's name, or system:detect when it expired."),
  resolution: string.omitempty.doc("confirmed, false_positive or expired."),
});

export const IncidentQuery = object("IncidentQuery", {
  open: boolean.doc("Only incidents that are not resolved."),
  key: string.doc("Only this key's incidents, by key id."),
  before: int64.doc("Only incidents with an id below this: the cursor for paging."),
  limit: int.doc("The most incidents to return, 1 to 500. Default 50."),
});

export const IncidentList = object("IncidentList", {
  incidents: array(Incident),
  more: boolean.doc("There are older incidents beyond this page: pass the last id as before."),
});

export const IncidentEvidence = object("IncidentEvidence", {
  address: string.omitempty.doc("The client address. Left out unless expose_client_addresses is on."),
  usual: string.omitempty.doc("For a new network, the networks the key normally uses, busiest first. Left out unless expose_client_addresses is on."),
  network: string.omitempty.doc("The network (IPv4 /24, IPv6 /64). Left out unless expose_client_addresses is on."),
  address_withheld: boolean.omitempty.doc("There is an address or network, which is left out because expose_client_addresses is off."),
  country: string.omitempty,
  asn: int64.omitempty,
  as_org: string.omitempty,
  client: string.omitempty.doc("What called: the User-Agent reduced to a product and major version."),
  observed: string.omitempty.doc("What the rule saw, for a rule that compares: a rate, a spend, a place."),
  baseline: string.omitempty.doc("What the key normally does."),
  detail: string.omitempty,
});

export const IncidentDetection = object("IncidentDetection", {
  id: int64,
  time,
  rule: string,
  severity: string,
  evidence: IncidentEvidence,
});

export const KnownSourceCandidate = object("KnownSourceCandidate", {
  kind: string.doc("cidr, country, asn or client."),
  value: string.omitempty.doc("The value to add. Empty for a network while expose_client_addresses is off."),
  label: string.omitempty,
  withheld: boolean.omitempty,
});

export const IncidentDetail = object("IncidentDetail", {
  ...Incident.fields,
  detections: array(IncidentDetection).doc(
    "What fired, oldest first, at most 100: the detections that escalated the incident (the first and the newest, if there are more), then the oldest and the newest of the rest. detection_count says how many there were.",
  ),
  actions: array(AuditEntry).doc(
    "The audit entries that carry the incident's id: its opening and escalations by system:detect, and what operators did about it. With the detections, the timeline.",
  ),
  known_source_candidates: array(KnownSourceCandidate).doc(
    "The places the detections saw, which this was me can add as known sources. None for a canary, and none from a retired_secret detection.",
  ),
  addresses_withheld: boolean.omitempty.doc("A client address or network was left out of the evidence because expose_client_addresses is off."),
});

export const ResolveIncidentRequest = object("ResolveIncidentRequest", {
  as: string.omitempty.doc(
    "confirmed (the default) or false_positive (false-positive is accepted). A false positive lets what the incident held out of the key's baseline back in, so it is the operator's call. expired is only ever set by kman.",
  ),
});

export const CandidateRef = object("CandidateRef", {
  kind: string.doc("cidr, country, asn or client."),
  value: string.doc("The candidate's value."),
});

export const ThisWasMeRequest = object("ThisWasMeRequest", {
  add_known_sources: boolean.omitempty.doc("Also add the places the incident saw as known sources, so they stop counting as new. Never for a canary."),
  install_wide: boolean.omitempty.doc("Add them for every key, not just this one. Needs add_known_sources."),
  kinds: array(string).omitempty.doc("Add only these kinds: country, asn, client, network. Default all. Needs add_known_sources."),
  label: string.omitempty.doc("The label for the known sources. Default says which incident they came from. Needs add_known_sources."),
  expected_candidates: array(CandidateRef).omitempty.doc(
    "Precondition: the non-withheld candidates the operator reviewed when opening confirmation. If the incident has seen any place not in this list, the request fails with conflict without resolving the incident or adding known sources.",
  ),
  selected_candidates: array(CandidateRef).omitempty.doc("Add only these specific candidates (each must be a place the incident saw). Needs add_known_sources."),
});

export const ThisWasMeResult = object("ThisWasMeResult", {
  incident: Incident,
  added: array(KnownSource).doc("The known sources added."),
  already_known: int.omitempty.doc("Places that were already known sources in that scope, so none was added."),
  withheld_networks: int.omitempty.doc("Networks that were not added, because adding one would give it out while expose_client_addresses is off."),
});

export const SpendPeriod = object("SpendPeriod", {
  period: string.doc("The day, such as 2026-11-11, or the month, such as 2026-11."),
  cost_micro: amount.doc("What has been charged, in microdollars, estimated_micro included."),
  estimated_micro: amount.doc("The part of cost_micro charged as an estimate: the whole reservation, for a response that was cut off or reported no usage."),
  reserved_micro: amount.doc("Held for requests in flight. A cap counts it as it counts cost_micro."),
  requests: int64.doc("Requests charged."),
  unmetered_requests: int64.doc("Requests forwarded that could not be metered, whose cost is unknown and so is not in cost_micro."),
  cap_micro: amount.omitempty.doc("The key's cap for the period, in microdollars. Absent for none."),
  projected_micro: amount.omitempty.doc(
    "For the month, in a read of one key: what the month is on course to cost, which is cost_micro plus the daily average of the last 7 days for each day left, as the budget_projection alert counts it. Absent when it is nothing.",
  ),
});

export const KeySpend = object("KeySpend", {
  today: SpendPeriod,
  month: SpendPeriod,
  warn_percents: array(int).omitempty.doc(
    "In a read of one key: the percentages of a cap or soft budget that raise a warning when crossed, the key's own or the install's. Absent for none.",
  ),
});

// A key's latest request, as its places keep it, which outlive the events. It holds no client address.
export const KeyLastSeen = object("KeyLastSeen", {
  at: time,
  country: string.omitempty.doc("ISO 3166-1 alpha-2 country code, when there is a country database that knows the address."),
  asn: string.omitempty.doc("The autonomous system number, when there is an ASN database that knows the address."),
  as_org: string.omitempty.doc("The autonomous system's organisation, from the ASN database."),
  client: string.omitempty.doc("The client: the User-Agent reduced to a product and major version, or none."),
});

// It never holds the secret, which is shown once, in CreatedKey.
export const Key = object("Key", {
  id: string.doc("The key id: the non-secret handle inside the key, and how this API addresses it."),
  name: string.omitempty.doc("An optional label, unique among keys not revoked."),
  kind: string.doc(
    "standard, or canary: a key with no credential that forwards nothing and raises an alert when used. A canary is not in the list of keys; GET /canaries lists them.",
  ),
  upstream_id: string.omitempty,
  upstream: string.omitempty.doc("The upstream's name. Absent once a revoked key's upstream is deleted."),
  credential_id: string.omitempty,
  credential: string.omitempty.doc("The credential's name. Absent once a revoked key's credential is deleted."),
  status: string.doc("active, disabled or revoked."),
  expired: boolean.doc("Whether its expiry has passed, whatever its status."),
  note: string.omitempty,
  tags: array(string),
  policy: json.doc("The key's policy, a JSON object: empty until it is edited."),
  policy_version: int.doc("The version of the policy format the policy is in."),
  expires_at: time.doc("When the key stops working. Every key has one: there is no never. A canary has none, and shows the zero time."),
  created_at: time,
  spend: KeySpend.optional.doc("What the key has spent today and this month, beside its caps. Shown when the key is read, and not in the audit log."),
  last_seen: KeyLastSeen.optional.doc(
    "When the key was last used, forwarded or refused, and from where. Absent for a key never used. Shown when the key is read or listed, and not in the audit log.",
  ),
  revision: string.omitempty.doc(
    "Stands for the key's policy and expiry: it changes when either does, and with nothing else. Give it to an update as if_revision to have the update refused if either has changed since. Shown when the key is read, listed or updated, and not in the audit log.",
  ),
});

export const CreatedKey = object("CreatedKey", {
  proxy_url: string.omitempty.doc("The running proxy origin on the kman host, including its bound port."),
  key: Key,
  secret: string.doc("The virtual key itself (kmn_...). kman keeps only its hash, so it is shown only this once."),
  sdk_env: string.omitempty.doc("The variable an SDK for its upstream reads the key from."),
  sdk_base_path: string.omitempty.doc("Appended to kman's proxy URL to make an SDK's base URL."),
});

export const KeyList = object("KeyList", { keys: array(Key) });

export const KeyQuery = object("KeyQuery", { name: string.doc("Only the key not revoked with this name.") });

export const CreateKeyRequest = object("CreateKeyRequest", {
  name: string.omitempty.doc("An optional label: 1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit, unique among keys not revoked."),
  upstream: string.doc("The upstream's name or id."),
  credential: string.omitempty.doc("The credential's name or id. Needed when the upstream has more than one."),
  ttl_seconds: int64.optional.doc("How long the key stays valid from now, at most the maximum key lifetime. Defaults to the default key TTL."),
  note: string.omitempty.doc("Free text of at most 1024 bytes, with no control characters."),
  tags: array(string).omitempty.doc("At most 32 labels of a-z, 0-9, '.', '_', ':' and '-'."),
  policy: json.omitempty.doc("The key's policy, a JSON object. Defaults to the empty policy."),
});

export const KeyUpdate = object("KeyUpdate", {
  name: string.optional.doc("A new name, or empty for none."),
  note: string.optional.doc("A new note, or empty for none."),
  tags: array(string).optional.doc("The new tags, which replace the old ones."),
  ttl_seconds: int64.optional.doc(
    "A new expiry, this long from now. It may not be later than the key's creation plus the maximum key lifetime, unless that shortens the key's life.",
  ),
  policy: json.omitempty.doc("The new policy, a JSON object, which replaces the old one."),
  if_revision: string.omitempty.doc(
    "Make the update only if the key still has this revision, so that its policy and expiry are as they were when it was read: otherwise it is refused as a conflict and changes nothing.",
  ),
});

export const ContainKeyRequest = object("ContainKeyRequest", {
  incident_id: int64.omitempty.doc(
    "The incident this is done for. It must exist, be about this key and be unresolved. The audit entry carries its id, so the incident's timeline shows the action. Disabling leaves the incident open; revoking resolves it as confirmed.",
  ),
});

export const SourceMatch = object("SourceMatch", {
  id: int64.doc("The known source's id."),
  kind: string.doc("cidr, country, asn or client."),
  value: string,
  label: string.doc("What the operator calls it."),
});

export const PlaceQuery = object("PlaceQuery", { kind: string.doc("Only places of this kind: country, asn, network or client.") });

export const Place = object("Place", {
  kind: string.doc("country, asn, network or client."),
  value: string.doc(
    "An ISO 3166-1 alpha-2 country code, an AS number, an IPv4 /24 or IPv6 /64 network, or a client: the User-Agent reduced to a product and major version, such as openai-python/3, or none. Empty for the other row.",
  ),
  other: boolean.omitempty.doc("This row counts every place of its kind past the first 1,000 the key was seen from."),
  label: string.omitempty.doc("A name for the value, when kman has one: an AS's organisation, from the ASN database."),
  first_seen: time,
  last_seen: time,
  requests: int64.doc("Requests kman forwarded from here, and realtime sessions."),
  refused: int64.doc("Requests kman refused from here."),
  without_secret: int64.omitempty.doc(
    "How many of the refused requests named the key without a working secret. Anyone who knows the key id can send those, so they show nothing about where the key is used from.",
  ),
  known: array(SourceMatch).omitempty.doc(
    "The known sources that apply to the key and name this place: a country, ASN or client source of this value, or a CIDR source that holds all of this network. None applies to a canary.",
  ),
});

export const KeyPlaces = object("KeyPlaces", {
  key_id: string,
  places: array(Place).doc("Most recently seen first."),
  networks_withheld: boolean.omitempty.doc("Network places were left out because expose_client_addresses is off."),
  geoip: GeoIP.doc("Which GeoIP databases kman has. Without one, a key has no country or AS places."),
});

export const KeyCaller = object("KeyCaller", {
  client: string.omitempty.doc("The User-Agent reduced to a product and major version, or none."),
  country: string.omitempty,
  asn: string.omitempty.doc("The autonomous system number."),
  as_org: string.omitempty.doc("The autonomous system's organisation."),
  address: string.omitempty.doc("The client address, only when expose_client_addresses is on."),
  requests: int64.doc("Requests kman forwarded, and realtime sessions."),
  refused: int64.doc("Requests kman refused."),
  first_seen: time.doc("The first of these requests in the 7 days."),
  last_seen: time,
  known: array(SourceMatch).omitempty.doc(
    "The known sources that apply to the key and name this caller's country, AS, client or address. Each names only that: a known country says nothing of who is calling from it. None applies to a canary.",
  ),
});

export const KeyCallers = object("KeyCallers", {
  key_id: string,
  since: time.doc("The start of the 7 days. Events older than the retention setting are gone, so a shorter retention shows less."),
  callers: array(KeyCaller).doc(
    "The most recently seen first, at most 50. A caller is the events that show the same client, country and AS, and the same client address when expose_client_addresses is on.",
  ),
  total: int.doc("How many callers there are. More than the length of callers when the list was cut."),
  addresses_withheld: boolean.omitempty.doc("Client addresses were left out, and no CIDR known source was matched, because expose_client_addresses is off."),
  geoip: GeoIP.doc("Which GeoIP databases kman has. A caller has no country or AS when it has none, or when no database holds the address."),
});

export const KeyClient = object("KeyClient", {
  address: string.doc("The client address: the connection's, or X-Forwarded-For only through trusted_proxies."),
  requests: int64.doc("Forwarded requests and realtime sessions."),
  blocked: int64.doc("Requests kman refused: a locked address, a refused key, a policy."),
  first_seen: time,
  last_seen: time,
  country: string.omitempty.doc("ISO 3166-1 code, from the country database, when there is one that knows the address."),
  asn: int64.omitempty.doc("The autonomous system number, from the ASN database, when there is one that knows the address."),
  cost_micro: amount.doc("The known cost of its requests, in microdollars."),
  unmetered_requests: int64.omitempty.doc("Forwarded requests whose cost is not known, which cost_micro does not include."),
});

export const KeyClients = object("KeyClients", {
  key_id: string,
  clients: array(KeyClient).doc("The addresses the key was used from, the most recently seen first, at most 50. A request that came in on a Unix socket has no address and is not counted."),
  total: int.doc("How many distinct addresses the key was used from. More than the length of clients when the list was cut."),
});

export const PolicyPreviewRequest = object("PolicyPreviewRequest", { policy: json.doc("The policy to judge, as the update of a key takes it.") });

export const RefusedRequests = object("RefusedRequests", {
  code: string.doc("The error code the app would get: unmetered_request, unknown_model_price, model_not_allowed or path_not_allowed."),
  operation: string.omitempty.doc("The requests' method and path, for unmetered_request and path_not_allowed."),
  model: string.omitempty.doc("The model they asked for, for unknown_model_price and model_not_allowed."),
  requests: int64,
});

export const PolicyPreview = object("PolicyPreview", {
  key_id: string,
  since: time.doc("The requests judged were forwarded from this time on."),
  requests: int64.doc("How many of them the policy would refuse."),
  refused: array(RefusedRequests).doc("Those requests by why they would be refused, the most first."),
  partial: boolean.omitempty.doc("The key sent more than the preview reads, so only the newest were judged and the counts are at least these."),
});

// The rates that a price may leave out, which then follow another.
export const PriceOverrideRates = object("PriceOverrideRates", {
  cached_micro: amount.optional.doc("Cached input. Absent: billed at the input price."),
  cache_write_micro: amount.optional.doc("Cache writes. Absent: billed at the input price."),
  cache_write_1h_micro: amount.optional.doc("One-hour cache writes. Absent: billed at the cache write price."),
  audio_input_micro: amount.optional.doc("Audio input. Absent: billed at the input price."),
  audio_output_micro: amount.optional.doc("Audio output. Absent: billed at the output price."),
  audio_cached_micro: amount.optional.doc("Cached audio input. Absent: billed at the audio input price."),
});

// An operator's price for one model, in the whole install or on one upstream. It wins over the built-in entries until it
// is removed, and replaces a whole entry: the built-in's long-context bands, service tiers and per-call fees do not apply.
export const PriceOverride = object("PriceOverride", {
  upstream: string.omitempty.doc("The upstream it applies to, by name. Absent for an install-wide override."),
  upstream_id: string.omitempty,
  model: string.doc("The model id, matched exactly."),
  input_micro: amount,
  output_micro: amount,
  max_output: amount.doc("The most tokens one response can output, which sizes reservations."),
  ...PriceOverrideRates.fields,
  hides: array(string).omitempty.doc("The sections of the price table whose built-in entry for this model it hides: global or a preset's name."),
  actor: string.doc("Who last set it."),
  updated_at: time,
});

// Setting the prices that an override already has changes nothing and records nothing.
export const PriceOverrideSet = object("PriceOverrideSet", {
  upstream: string.omitempty.doc("The upstream to price it on, by name or id. Absent for the whole install."),
  model: string.doc("The model id, matched exactly."),
  input_micro: amount.expected.doc("Input, in microdollars per million tokens."),
  output_micro: amount.expected.doc("Output, in microdollars per million tokens."),
  max_output: amount.expected.doc("The most tokens one response can output, which sizes reservations."),
  ...PriceOverrideRates.fields,
});

export const PriceOverrideRef = object("PriceOverrideRef", {
  upstream: string.doc("The upstream it is on, by name or id. Absent for an install-wide override."),
  model: string.doc("The model id, matched exactly."),
});

export const PriceOverrideImport = object("PriceOverrideImport", { overrides: array(PriceOverrideSet) });

export const PriceOverrideImportResult = object("PriceOverrideImportResult", {
  changed: int.doc("How many it added or changed, each with its own audit entry."),
  unchanged: int.doc("How many already had these prices."),
  overrides: array(PriceOverride).doc("Every override it named, as it now stands."),
});

export const PriceBand = object("PriceBand", { above_tokens: amount, input_micro: amount, output_micro: amount });

export const PriceToolFee = object("PriceToolFee", { tool: string, micro: amount });

// One model in the price table. Prices are per million tokens unless a field says otherwise.
export const PriceModel = object("PriceModel", {
  preset: string.omitempty.doc("The preset this entry belongs to. Absent for a global entry, which every upstream falls back to."),
  model: string.doc("The model id, matched exactly."),
  mode: string.doc("chat, responses, completion, embedding or realtime."),
  input_micro: amount,
  output_micro: amount,
  cached_micro: amount.optional.doc("Cached input. Absent: billed at the input price."),
  cache_write_micro: amount.optional.doc("Cache writes. Absent: billed at the input price."),
  audio_input_micro: amount.optional.doc("Audio input. Absent: billed at the input price."),
  audio_output_micro: amount.optional.doc("Audio output. Absent: billed at the output price."),
  max_output: amount.doc("The most tokens one response can output, which sizes reservations."),
  reviewed: boolean.doc("Whether a person checked max_output against the provider's docs."),
  context_window: amount.omitempty,
  long_context: array(PriceBand).omitempty.doc("Prices for a whole request whose input is over a size."),
  service_tiers: array(string).omitempty.doc("The service tiers with their own prices."),
  per_minute_micro: amount.omitempty.doc("Voice: per minute, billed per second."),
  per_text_input_micro: amount.omitempty.doc("Voice: per text input."),
  tool_fees: array(PriceToolFee).omitempty.doc("Server-tool fees, per call."),
});

export const PriceQuery = object("PriceQuery", {
  preset: string.doc("Only this preset's entries, or global for the global ones, and the overrides that reach them: install-wide ones and those on an upstream built from it."),
  model: string.doc("Only models whose id contains this, in any case. It narrows the overrides too."),
});

export const PriceDataStatus = object("PriceDataStatus", {
  generated_at: time,
  age_seconds: int64,
  age_days: int64,
  stale: boolean.doc("Whether the table is past 60 days old."),
  notice: string.omitempty.doc("What to tell the operator when it is stale."),
});

export const PriceList = object("PriceList", {
  status: PriceDataStatus,
  models: array(PriceModel).doc("The built-in entries. An override below may hide one."),
  overrides: array(PriceOverride).doc("The price overrides, which win over the built-in entries until removed."),
});

export const PruneRequest = object("PruneRequest", {
  before: time.expected.doc("Delete what is older than this: events, hourly usage, and alerts delivered before it. Not in the future."),
  audit_log: boolean.omitempty.doc(
    "Also delete the audit log's entries older than before. The one thing that ever deletes from the audit log. The prune is recorded in the log, and that record stays.",
  ),
});

export const PruneResult = object("PruneResult", {
  before: time,
  events: int64.doc("Events deleted."),
  hourly_usage: int64.doc("Hourly usage rows deleted: those whose hour ended before the date."),
  delivered_alerts: int64.doc("Alerts deleted that were delivered before the date. Pending and failed alerts are kept."),
  audit_entries: int64.doc("Audit log entries deleted. 0 unless audit_log was set."),
});

export const RotateKeyRequest = object("RotateKeyRequest", {
  grace_seconds: int64.omitempty.doc("How long the old secret keeps working beside the new one, at most 30 days. Absent or 0 ends it at once, on the next request."),
  incident_id: int64.omitempty.doc("The incident this is done for. It must exist, be about this key and be unresolved. The rotation is audited with its id and resolves it as confirmed."),
});

export const RotatedKey = object("RotatedKey", {
  key: Key.doc("The same key, with the same id, spend, policy and history: only its secret is new."),
  secret: string.doc("The new virtual key (kmn_...). kman keeps only its hash, so it is shown only this once."),
  previous_valid_until: time.optional.doc("When the old secret stops working. Absent when it stopped at once."),
  sdk_env: string.omitempty.doc("The variable an SDK for its upstream reads the key from."),
});

export const KeyRotation = object("KeyRotation", {
  at: time,
  actor: string.doc("The admin token that rotated the key."),
  grace_seconds: int64.doc("The grace period asked for."),
  incident_id: int64.omitempty.doc("The incident it was done for."),
  old_secret_until: time.doc("When the secret it replaced stopped working, or will: at the end of the grace period, or sooner if the key was rotated again or revoked."),
  old_secret_kept_until: time.doc("Until when kman keeps that secret's hash, to recognise it. It never works again."),
});

export const KeyRotations = object("KeyRotations", {
  key_id: string,
  rotations: array(KeyRotation).doc("The newest first, at most 50, from the audit log: a rotation pruned from it is not listed."),
  total: int.doc("How many rotations the audit log holds. More than the length of rotations when the list was cut."),
});

export const CompromisedCredential = object("CompromisedCredential", {
  credential: Credential,
  rotated_keys: array(RotatedKey).doc("Every virtual key on the credential that was not revoked, oldest first, with its new secret, shown only this once. Each is an app that needs its new key."),
});

export const CompromiseCredentialRequest = object("CompromiseCredentialRequest", {
  secret: secret.doc("The new real secret, made at the provider after the leaked one was revoked there. kman seals it and never shows it again."),
  incident_id: int64.omitempty.doc(
    "The incident this is done for. It must exist, be unresolved and be about a key on this credential. The compromise and that key's rotation are audited with its id, and it is resolved as confirmed.",
  ),
});

export const Settings = object("Settings", {
  max_key_lifetime_seconds: int64.doc("The longest any virtual key may stay valid. No key is created or extended past it. Default 365 days."),
  default_key_ttl_seconds: int64.doc("How long a new virtual key stays valid unless told otherwise. At most the maximum key lifetime. Default 90 days."),
  spend_timezone: string.doc("The IANA time zone in which daily and monthly spend periods start at 00:00. Default UTC. A change takes effect when kman restarts."),
  expose_client_addresses: boolean.doc(
    "Whether the admin API may tell which client addresses used a key (GET /keys/{id}/clients), the networks a key was used from (GET /keys/{id}/places), and the client address of each event (GET /events and its stream). Off by default: an address is personal data, and it stays out of the API until an operator turns it on. Turning it on and off is audited.",
  ),
  learning_period_seconds: int64.doc(
    "How long, from its first forwarded request, a key's location rules (a new country, ASN, network or client) only record where it is used from, before they raise detections. A key's policy may set its own (learning_period). 0 is no learning period. Default 7 days, at most 90. A change applies at once, to keys that have already learned too: lowering it ends learning for the keys that have passed the shorter period, and raising it puts keys that had finished learning back into learning until the longer period, counted from each key's first forwarded request, has passed.",
  ),
  soft_budget_defaults: array(int).doc(
    "The percentages of each spend cap or soft budget that raise a warning when crossed, rising, for keys whose policy sets none (soft_budget_percents). Each warns once per day or month. Default 50, 80, 100; an empty list warns for no key that sets none. A change takes effect at the next check, within a minute.",
  ),
  retention: string.doc(
    "How long kman keeps events, hourly usage and delivered alerts: default (30 days of events and delivered alerts, 400 days of hourly usage) or keep_everything (never prune automatically). Changes apply without restarting.",
  ),
  update_check: boolean.doc("When true, kman asks the GitHub releases API once a day whether a newer release exists. Off by default. Changes apply without restarting."),
  trusted_proxies: array(string).doc("Addresses or CIDR networks of reverse proxies in front of the proxy listener whose X-Forwarded-For kman trusts. Changes apply without restarting."),
  dashboard_trusted_proxies: array(string).doc(
    "Addresses or CIDR networks of reverse proxies in front of the dashboard whose X-Forwarded-For kman trusts. Changes apply without restarting.",
  ),
});

export const SettingsUpdate = object("SettingsUpdate", {
  max_key_lifetime_seconds: int64.optional,
  default_key_ttl_seconds: int64.optional,
  spend_timezone: string.optional,
  soft_budget_defaults: array(int).optional,
  learning_period_seconds: int64.optional,
  expose_client_addresses: boolean.optional,
  retention: string.optional,
  update_check: boolean.optional,
  trusted_proxies: array(string).optional,
  dashboard_trusted_proxies: array(string).optional,
});

export const Upstream = object("Upstream", {
  id: string,
  name: string,
  preset: string.omitempty.doc("The preset it was copied from. Absent for a custom upstream."),
  preset_version: int.omitempty.doc("The version of the preset it was last copied from."),
  update_available: boolean.omitempty.doc("Whether this kman holds a newer version of the preset: see the sync operation."),
  profile: string.doc("openai, anthropic or generic."),
  host: string,
  port: int,
  tls: boolean,
  server_name: string.omitempty.doc("The TLS server name, when it is not the host."),
  path_allowlist: array(string).doc("The rules a request must match, as METHOD /path: * is any method or one segment, and a last segment of ** is the rest of the path."),
  inject_usage: boolean.doc("Whether OpenAI-style streams get stream_options.include_usage."),
  auth: Auth,
  sdk_env: string.omitempty.doc("The variable an SDK for this upstream reads its key from."),
  sdk_base_path: string.omitempty.doc("Appended to kman's proxy URL to make an SDK's base URL."),
  price_multiplier_ppm: int64.doc("What built-in prices and install-wide overrides are multiplied by on this upstream, in parts per million: 1000000 is x1."),
  credentials: array(Credential).omitempty.doc("Its credentials, by name. Never a secret."),
  base_url: string.omitempty.doc(
    "In a read or a list: the base URL to give an app for this upstream, which is kman's proxy as reached from the server host plus sdk_base_path. Absent when the proxy is not listening.",
  ),
  created_at: time,
  updated_at: time,
});

export const UpstreamList = object("UpstreamList", { upstreams: array(Upstream) });

// What can be set on an upstream. What is not given stays as it is: as the preset or the default has it when adding, and
// unchanged when updating.
const upstreamSettable = {
  profile: string.optional.doc("openai, anthropic or generic. A custom upstream defaults to generic."),
  host: string.optional.doc("A host name or IP address, with no scheme, port or path. A custom upstream needs one."),
  port: int.optional.doc("A custom upstream defaults to 443 with TLS and 80 without."),
  tls: boolean.optional.doc("A custom upstream defaults to true."),
  server_name: string.optional.doc("The TLS server name, when it is not the host."),
  path_allowlist: array(string).optional.doc("The rules a request must match, as METHOD /path. A custom upstream needs at least one; * /** allows everything."),
  inject_usage: boolean.optional.doc("Only for the openai profile."),
  auth: Auth.optional.doc("A custom upstream defaults to Authorization: Bearer {key}, or x-api-key: {key} on the anthropic profile."),
  sdk_env: string.optional,
  sdk_base_path: string.optional,
  price_multiplier_ppm: int64.optional.doc(
    "What built-in prices and install-wide overrides are multiplied by on this upstream, in parts per million, for a regional uplift: 1000000 is x1, the default, and 1100000 is x1.1. Above 0, up to x100. It does not touch a per-upstream override or a cost the provider reports.",
  ),
};

export const AddUpstreamRequest = object("AddUpstreamRequest", {
  name: string.omitempty.doc("1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit. With a preset, it defaults to the preset's name."),
  preset: string.omitempty.doc("The preset to copy. Absent to build a custom upstream from the settings."),
  ...upstreamSettable,
  credential: NewCredential.optional.doc("A first credential, added in the same transaction: a bad secret adds no upstream either."),
});

export const UpstreamUpdate = object("UpstreamUpdate", { name: string.optional.doc("A new name."), ...upstreamSettable });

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

export const Whoami = object("Whoami", {
  actor: string.doc("The name of the admin token the request was made with."),
  dashboard_served: boolean.omitempty.doc("This server also serves the embedded web dashboard."),
});

export const AdminToken = object("AdminToken", {
  name: string.doc("The token's name, which is the actor of every change made with it."),
  created_at: time,
  last_used_at: time.optional.doc("When the token last authenticated a request, to the minute. Absent if never."),
  revoked_at: time.optional.doc("When the token was revoked. Absent while it is live."),
});

export const CreatedAdminToken = object("CreatedAdminToken", {
  token: AdminToken,
  secret: string.doc("The token itself (kma_...). kman keeps only its hash, so it is shown only this once."),
});

export const AdminTokenList = object("AdminTokenList", { tokens: array(AdminToken) });

export const CreateAdminTokenRequest = object("CreateAdminTokenRequest", {
  name: string.doc("1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit. A revoked token's name stays taken."),
});

export const UpdateStatus = object("UpdateStatus", {
  enabled: boolean.doc("Whether update_check is enabled. kman asks the GitHub releases API once a day only when it is."),
  current: string.omitempty.doc("This binary's version, such as v0.1.0, or empty for a build that is not a release."),
  latest: string.omitempty.doc("The newest release the last successful check found."),
  available: boolean.doc("Whether Latest is newer than Current."),
  url: string.omitempty.doc("The page of the latest release."),
  checked_at: time.optional.doc("When the last check ran, successful or not."),
  error: string.omitempty.doc("Why the last check failed, if it did. Latest is still what an earlier check found."),
});

export const UsageQuery = object("UsageQuery", {
  granularity: string.doc("Bucket granularity: daily (default) or hourly."),
  days: int.doc("How many calendar days to return when granularity is daily, 1 to 400. Default 30."),
  hours: int.doc("How many UTC hours to return when granularity is hourly, 1 to 168. Default 24."),
  key_id: string.doc("Filter to a single virtual key id. Absent: every key in the install."),
});

export const UsagePoint = object("UsagePoint", {
  bucket: string.doc("The bucket label: YYYY-MM-DD in spend_timezone when daily, or RFC 3339 UTC hour start when hourly."),
  cost_micro: amount.doc("Cost in microdollars for this bucket."),
  estimated_micro: amount.omitempty.doc("The part of cost_micro charged as an estimate (daily granularity)."),
  requests: int64.doc("Forwarded requests and realtime sessions in this bucket."),
  blocked: int64.omitempty.doc("Requests refused by kman in this bucket (hourly granularity)."),
  errors_4xx: int64.omitempty.doc("Forwarded requests that answered 4xx (hourly granularity)."),
  errors_5xx: int64.omitempty.doc("Forwarded requests that answered 5xx (hourly granularity)."),
  tokens_in: amount.omitempty.doc("Input tokens recorded in this bucket (hourly granularity)."),
  tokens_out: amount.omitempty.doc("Output tokens recorded in this bucket (hourly granularity)."),
  unmetered_requests: int64.doc("Forwarded requests whose cost was unknown."),
});

export const UsageSeries = object("UsageSeries", {
  granularity: string.doc("Bucket granularity: daily or hourly."),
  key_id: string.omitempty.doc("The virtual key id when filtered to one key."),
  spend_timezone: string.doc("The install's spend_timezone setting (IANA name). Daily buckets follow this time zone; hourly buckets are UTC."),
  total_cost_micro: amount.doc("Total cost across the returned points, in microdollars."),
  total_requests: int64.doc("Total forwarded requests and realtime sessions across the returned points."),
  total_blocked: int64.doc("Total refused requests across the returned points (hourly granularity)."),
  points: array(UsagePoint).doc("Chronologically ordered buckets, gap-filled with zeros where no traffic occurred."),
});
