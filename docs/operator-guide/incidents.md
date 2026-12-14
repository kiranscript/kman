# Incidents and known sources

When something anomalous happens on a key, kman opens an **incident**: one case per key grouping detections until you resolve it. Incidents are raised by [canary key](canaries.md) usage or [location rules](#location-rules) (`new_country`, `new_asn`, `new_network`, `new_client`, `retired_secret`).

Every incident receives a sequential integer ID (`7`) tracked in logs, alerts, the dashboard, and the `/admin/v1` API.

## How an incident behaves

- **One open incident per key.** Subsequent detections on the same key attach to its open incident; a new incident opens only after the previous one resolves or expires.
- **Alerts on open and escalation.** Escalation triggers on higher severity (`low` < `medium` < `high` < `critical`), a new rule firing, or a firing after 1 hour of silence. Repeated identical detections increment counters without flooding [alert channels](alerts.md).
- **Structured server logs.** Opening or escalating an incident emits a `WARN` log line (or `ERROR` for critical/canary incidents) with `id`, `severity`, `rule`, `key`, and dashboard path, never leaking client IPs to stdout logs.
- **Auto-expiration.** Unacknowledged, non-critical incidents quiet for 7 days resolve automatically as `expired` (checked every 15 minutes). **Acknowledged incidents and all critical/canary incidents never expire.**
- **Lifecycle states:** `open`, `acknowledged`, and `resolved` (`confirmed`, `false_positive`, or `expired`).

## Reviewing and responding in the dashboard

Open **Overview** (`/ui/`) or **Incidents** (`/ui/incidents`, `/ui/incidents/<id>`):

- Open incidents sort by severity first, then recency, showing the full detection timeline, rules fired, observed country/AS/client (plus caller IP when `expose_client_addresses` is enabled in **Settings**; see [ADR 0010](../adr/0010-client-addresses-are-opt-in-on-the-admin-api.md)), and audit history.
- Each incident detail view walks through the guided response checklist:
  - **Acknowledge** (`POST /admin/v1/incidents/{id}/ack`): prevents expiration while keeping the case active.
  - **This was me** (`POST /admin/v1/incidents/{id}/this-was-me`): resolves as `false_positive` and optionally saves the observed country, ASN, client, or network CIDR as a [known source](#known-sources) (scoped to the key or install-wide; network CIDRs require `expose_client_addresses` on; canary incidents never accept known sources).
  - **Disable key** (`POST /admin/v1/keys/{id}/disable` with `incident_id`): pauses the key immediately while keeping the incident open.
  - **Rotate key** (`POST /admin/v1/keys/{id}/rotate` with `incident_id`): issues a fresh secret (with optional grace period) and resolves the incident as `confirmed`.
  - **Revoke key** (`POST /admin/v1/keys/{id}/revoke` with `incident_id`): kills the key permanently and resolves the incident as `confirmed`.
  - **Compromise credential** (**Upstreams & Credentials** or `POST /admin/v1/credentials/{ref}/compromise` with `incident_id`): replaces a leaked provider API key and atomically rotates every dependent virtual key.
  - **Resolve** (`POST /admin/v1/incidents/{id}/resolve` with `resolution: confirmed | false_positive`).

## An old secret used again

After a key [rotation](rotation.md), kman retains a hash of the replaced secret for 30 days. Once any grace period finishes, presenting that retired secret fails (`401 invalid_key`) and opens or escalates a `retired_secret` detection (`high`, or `critical` if the prior rotation answered an incident).

- If forgotten internal automation still holds the old secret, update the caller with the rotated secret and resolve with **This was me**.
- If unauthorized, investigate where the old secret was exposed (note the currently active secret was not compromised by this event alone, so inspect rotation history before rotating again).
- Disable per key if needed via policy `{"detect":{"retired_secret":false}}`.

Presenting a known key ID with an arbitrary wrong secret logs failed-auth events without generating `retired_secret` incidents.

## Location rules

Once a key completes its learning period, the first use (forwarded or refused by address lock) from a previously unseen place adds a detection:

| Rule | Fires on | Severity |
|---|---|---|
| `new_country` | First request from an unseen country (requires GeoIP) | `high` |
| `new_asn` | First request from an unseen Autonomous System (requires GeoIP) | `medium` |
| `new_network` | First request from an unseen IPv4 `/24` or IPv6 `/64` | `low` |
| `new_client` | First request with an unseen reduced client (`openai-python/3`, `curl/8`, `none`) | `medium` |

- **Learning period:** begins at the key's **first forwarded request** and runs for `learning_period` (default 7 days, configurable install-wide in **Settings** or per key in policy up to `90d`; `0s` disables learning). Increasing the setting puts previously learned keys back into learning until the longer window passes.
- **Initial GeoIP rollout:** enabling GeoIP after keys have finished learning raises an initial `new_country` / `new_asn` incident per active key; review and resolve via **This was me**.
- **Rule toggles:** disable individual rules per key via `policy.detect` (e.g., `{"detect":{"new_client":false}}`). See [Policy](../policy.md).
- **Flood bounding:** repeated novel places within a single batch coalesce after 100 detections per key while still recording every seen place.

## Known sources

A **known source** teaches location rules that a labelled origin is legitimate:

| Kind | Matches | Silences | Limits |
|---|---|---|---|
| `cidr` | Caller IP inside CIDR | All location rules (`new_country`, `new_asn`, `new_network`, `new_client`) | Up to IPv4 `/16` or IPv6 `/32` |
| `country` | Exact ISO country code | `new_country` only | Two uppercase letters (`DE`, `US`) |
| `asn` | AS number | `new_asn` only | Valid ASN |
| `client` | Reduced `User-Agent` | `new_client` only | Explicit `product/major` (`curl/8`); `none` and `unknown` rejected |

Manage known sources in the dashboard under **Known sources** (`/ui/known-sources`) or via `/admin/v1/known-sources` (install-wide or scoped to one key, up to 200 per scope). Known sources never bypass address locks, rate/spend caps, or canary triggers.

## See also

- [ADR 0014](../adr/0014-an-incident-is-one-case-per-key-and-an-operator-answers-it-with-commands.md), [ADR 0015](../adr/0015-the-location-rules-run-in-the-transaction-that-records-a-new-place.md).
- [Alerts](alerts.md), [Canary keys](canaries.md), [Rotating keys and replacing a leaked credential](rotation.md), [Admin API reference](../admin-api/README.md).
