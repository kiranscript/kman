# Canary keys

A canary is a decoy key nobody legitimate should ever use. Plant it where an attacker or scraper would find it: a `.env` file, an MCP client config, a shell profile, or a CI secret. The moment anyone sends it to kman, kman raises a critical alert naming the canary, where it was planted, and where the request originated.

Canaries carry no upstream credential, so kman never forwards requests for them and replies `401 invalid_key`, identical to any non-working key. Neither the `kmn_` secret nor the generated snippet reveals that the key is a canary.

## Make and plant one

Open **Canaries** (`/ui/canaries`) in the [dashboard](dashboard.md) (or call `POST /admin/v1/canaries` in the [admin API](../admin-api/README.md)):

- **Planted location (`planted`):** required description shown in alerts (e.g., `"the deploy repo .env"`, `"staging GitHub Actions secret"`).
- **Format (`format`):** generates ready-to-paste `env`, `shell`, `mcp`, or `ci` snippets using your chosen variable name (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.) and optional proxy base URL (`base_url`). Because a canary only triggers when sent to kman, include the reachable proxy base URL beside the secret where possible.
- **Tags & ignore list:** optional labels and trusted scanner CIDR exclusions ([Your own scanners](#your-own-scanners)).

The `kmn_…` secret is displayed once at creation and hashed immediately; nothing in listings, alerts, or the audit log shows it again.

## Inspecting state and activity

On **Canaries** (`/ui/canaries`) or via `GET /admin/v1/canaries`:

- `status` transitions from `armed` to `fired` upon first valid use.
- **Last fired / Uses / Last from** show timestamp, country, AS number/organisation, and client (`curl/8`, `openai-python/3`); per-IP caller addresses appear only when `expose_client_addresses` is enabled in **Settings**.
- A canary's **Known places** and **Live feed** entries record every attempt against it.

## When a canary fires

Every configured [alert channel](alerts.md) receives a `critical` alert (bypassing slow-channel queues via the priority lane within seconds) containing:

- canary name and key ID,
- where it was planted,
- caller IP, GeoIP country/ASN, client string, and HTTP method (never request headers or payload).

Firing also opens a `critical` [incident](incidents.md) for the canary. Critical incidents never auto-expire; additional hits increment counters on the open incident and coalesce alerts to at most once every 10 minutes per canary until you investigate and:

1. **Resolve** the incident (or **Revoke** the canary key with incident reference if retiring it), and
2. Click **Reset canary** (`POST /admin/v1/canaries/{id}/reset`) to return the canary to `armed` while preserving its historical fire counts and places.

## Your own scanners

Repository secret scanners or health probes may test discovered keys against your proxy. Add trusted scanner IPs or CIDRs (`allowed` up to IPv4 `/16` or IPv6 `/32`, max 100 entries) on the canary's edit form (`PATCH /admin/v1/canaries/{id}`):

- Matching requests are still logged as events, but **do not** fire the canary, increment its fire count, or raise alerts.
- Nothing else suppresses a canary — [known sources](incidents.md#known-sources) and learning periods never silence a canary.

## Keys vs. canaries

Canaries stay separated from ordinary virtual keys in main **Keys** lists and **Exposure** findings, and they never expire so planted traps remain active indefinitely. Because disabling or rotating a decoy would defeat detection semantics, only updating metadata/ignore CIDRs, resetting (`armed`), and revoking (`POST /admin/v1/keys/{id}/revoke`) are supported.

## What an attacker observes

Canaries look syntactically identical to real `kmn_` virtual keys (same prefix and checksum). Guessing a wrong secret against a canary ID fails quietly without triggering it; only presenting the exact planted secret triggers an alert, while returning standard `401 invalid_key` so attackers learn nothing from the response (`kmn_` detection rules in secret scanners are [intentionally published](scan.md#other-secret-scanners)).

See [ADR 0013](../adr/0013-a-canary-is-a-key-with-no-credential-and-a-row-of-its-own.md) for the underlying design.
