# Keys, policy and spend

A **virtual key** is what an app holds in place of a real API key. It names one upstream (and so one credential), it expires, and it carries a **policy** that says what it may do. Manage virtual keys and policies from the **Keys** page in the dashboard or via the `/admin/v1` admin API.

## The life of a key

- **Creation.** The secret is shown once in the dashboard (or returned once by `POST /admin/v1/keys`) and only its hash is stored. A key may be named (names are unique among keys that are not revoked) and may carry a note of up to 1024 bytes and up to 32 tags.
- **Expiry.** A new key expires after the `default_key_ttl` setting (90 days) or the `ttl` you set (`90d`, `36h`, `1h30m`). Updating `ttl` sets a new expiry that long from now. No key may be created or extended past `max_key_lifetime` (365 days), counted **from the key's creation**, so editing a key cannot keep it alive forever: an app must rotate or move to a new key before then. `never` is refused. An expired key is refused with `key_expired` from its first request after expiry.
- **Disable and enable** pause a key and resume it. **Revoke** is final: a revoked key can never be enabled, disabled, or updated, and its name becomes available again.
- All changes are recorded in the **Audit log** (`GET /admin/v1/audit`) with the dashboard actor or admin token that made the change, and take effect on the key's **next request** with no restart.

Notes:

- A request already running when its key is disabled or revoked runs to completion; only subsequent requests are refused.
- An idempotent transition (disabling a disabled key, revoking a revoked one) succeeds without recording a duplicate audit entry.
- Enabling a key does not extend its expiry: a key re-enabled after its expiry still answers `key_expired`.
- Revocation works directly by id after a key is revoked (since a revoked key's name may later belong to a new key).
- A key's upstream credential cannot be reassigned by editing the key; create a new key on the target upstream instead.

## The policy

A key's policy is a JSON value, empty by default, that replaces the previous policy whenever updated (`PATCH /admin/v1/keys/{id}` or saved in the dashboard). Unknown JSON fields are refused.

To update a policy safely without overwriting a concurrent change, pass the key's `if_revision` (returned when reading the key and incremented whenever its policy or expiry changes). If the revision no longer matches, the update is rejected (`conflict`) and changes nothing.

In the dashboard, a key's **Edit policy** form covers caps, soft budgets, address locks, model allowlists, path allowlists, rate limits, and expiry, preserves advanced settings (`learning_period`, `detect`), runs **Policy Preview** against the key's last 7 days of traffic to show which recent requests would be refused, and checks `if_revision` automatically.

Programmatic policy updates via `/admin/v1`:

<!-- policy:begin -->

```sh
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/keys/$KEY_ID" -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"policy":{"allowed_models":["gpt-4o-mini","gpt-4.1*"],"rpm_limit":60}}'
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/keys/$KEY_ID" -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"policy":{"allowed_paths":["POST /v1/chat/completions","POST /v1/embeddings"]}}'
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/keys/$KEY_ID" -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"policy":{"monthly_cap_micro":50000000}}'
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/keys/$KEY_ID" -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"policy":{}}'
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/keys/$KEY_ID" -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"policy":{"monthly_cap_micro":50000000,"monthly_budget_micro":40000000,"soft_budget_percents":[50,90,100]}}'
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/keys/$KEY_ID" -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"policy":{"learning_period":"3d","detect":{"new_client":false}}}'
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/keys/$KEY_ID" -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{"policy":{"daily_cap_micro":5000000,"monthly_cap_micro":50000000,"rpm_limit":120}}'
```

<!-- policy:end -->

| Field | Meaning |
|---|---|
| `daily_cap_micro` | Maximum daily spend in microdollars (1 000 000 = $1). Must be > 0. |
| `monthly_cap_micro` | Maximum monthly spend in microdollars. Must be > 0 and >= `daily_cap_micro` if both are set. |
| `daily_budget_micro` | Daily soft budget warning threshold that never refuses requests. Must be > 0 and <= `daily_cap_micro` if set. |
| `monthly_budget_micro` | Monthly soft budget threshold. Must be >= `daily_budget_micro` and <= `monthly_cap_micro` if set. |
| `soft_budget_percents` | Rising percentage thresholds (1..1000, up to 10 values) to warn on; omit to inherit `soft_budget_defaults`. |
| `allowed_models` | Allowed model ids: exact name or prefix ending in `*` (`gpt-4.1*`). |
| `allowed_paths` | Request rules the key must match, such as `POST /v1/chat/completions`. |
| `allowed_cidrs` | Networks allowed to use the key (`203.0.113.0/24` or a bare IP). |
| `allowed_countries` | ISO 3166-1 country codes (`US`). Requires a loaded GeoIP country database. |
| `rpm_limit` | Maximum requests per minute. |
| `learning_period` | How long [location rules](operator-guide/incidents.md#location-rules) only observe after the key's first forwarded request (`3d`, `36h`, `1h30m`, or `0s`, up to `90d`). Omit to use the install `learning_period` setting (7 days). Raising it re-enters learning if already elapsed. |
| `detect` | Disable specific detection rules for this key (`{"new_client": false}` among `new_country`, `new_asn`, `new_network`, `new_client`, `retired_secret`). Canary detection cannot be turned off. |

A cap or budget of `0` or less is rejected rather than interpreted as unlimited.

### Soft budgets and warnings

A cap refuses requests; a soft budget alerts without interrupting traffic. By default kman warns through [alert channels](operator-guide/alerts.md) at **50, 80, and 100 percent** of each cap (or `daily_budget_micro` / `monthly_budget_micro`, which also work with no cap). Each threshold fires **once per period** (once per day or month); crossing multiple thresholds in one step sends one alert for the highest crossed percentage. You can change the install default (`soft_budget_defaults`) in **Settings → Runtime settings** (or via `PATCH /admin/v1/settings`) and customize per-key percentages via `soft_budget_percents`.

A **projection** warns once per month when current spend plus the trailing 7-day daily average projected over remaining days in the month would exceed the monthly cap or budget (skipped once the 100 percent threshold has already fired).

Spend and expiry checks run at startup and every minute against flushed meter totals in `spend_timezone`. Warnings go only to channels with lifecycle alerts enabled, at `medium` severity below 100% and `high` at 100%. kman [also warns](operator-guide/alerts.md#warnings) before a key expires.

### Address locks

`allowed_cidrs` and `allowed_countries` restrict where requests may originate. Requests from anywhere else receive `403 address_not_allowed` before the request body is read. When both are set, both must match. Setting a country lock is rejected unless a GeoIP country database is loaded, and unmapped addresses fail the lock. See [Address locks and GeoIP](operator-guide/geoip.md). To inspect recent client addresses for a key, view the **Callers** table on its dashboard page (or `GET /admin/v1/keys/{id}/callers` once `expose_client_addresses` is enabled; see [Events and metrics](operator-guide/metrics.md#which-addresses-used-a-key)).

### Paths

A rule has the form `METHOD /path` (uppercase method or `*`). `*` matches one path segment; a trailing `**` matches one or more remaining segments. `* /**` permits everything. Matching is case-sensitive on paths and exact on methods.

Every upstream also defines a path allowlist (presets ship sensible defaults, shown on the **Upstreams** page), which applies to every key on that upstream. A key's `allowed_paths` replaces the upstream list for that key when no model allowlist is configured (for example, allowing OpenAI `/v1/batches` or `/v1/files`). On a key **with** `allowed_models`, a request must pass **both** lists so model restrictions cannot be bypassed through unmetered endpoints.

Path normalization strictly rejects `.` or `..` segments, empty segments (`//`), or decoded `/`, `\`, or control bytes (`403 path_not_allowed`), as well as `TRACE`, `CONNECT`, and `OPTIONS *`.

### Models

When `allowed_models` is set, kman extracts the top-level JSON string field `model`. Requests without a body, non-JSON/compressed bodies, duplicate `model` keys, wrong casing, or non-string values are refused with `unmetered_request`. Consequently `GET /v1/models` is rejected on model-restricted keys, and any model allowlist on a `generic` upstream rejects requests lacking a JSON `model`.

### Rate limits

`rpm_limit` enforces a sliding 1-minute per-key request window (`429 rate_limited` with `Retry-After`). Refused requests do not consume the key's RPM quota. Limiter state is bounded in memory (10 000 keys and 10 000 client addresses, LRU eviction).

Separately, any address sending more than 30 **invalid** keys in one minute (bad format, unknown id, bad secret; ignoring disabled/expired/revoked keys and grouping IPv6 `/64` prefixes) is throttled (`429 rate_limited`) for the remainder of that minute, including valid keys from that throttled address. Behind a reverse proxy, configure `trusted_proxies` in `kman.yaml` (see [TLS and reverse proxies](operator-guide/tls.md)).

## Spend and caps

Every key on an **OpenAI** or **Anthropic** profile upstream is metered (whether capped or uncapped): kman inspects response usage (tokens, model, service tier, server-tool calls, or provider-reported cost) and prices it from the [built-in price table](price-data.md) or your [price overrides](price-data.md#price-overrides). Spend today and this month appear on the **Overview**, **Keys**, and **Pricing** pages (`GET /admin/v1/keys`). Keys on a **generic** upstream are unmetered, so setting a spend cap or model allowlist on one causes `unmetered_request`.

Daily and monthly windows roll over at 00:00 in `spend_timezone` (default `UTC`). Changing `spend_timezone` in **Settings** requires a server restart (or takes effect at next start).

**How a request is admitted.** Before forwarding, kman reserves a worst-case estimate: `len(body) / 4` at the model's input price plus the output allowance (`max_tokens`, `max_completion_tokens`, `max_output_tokens`, or the model's maximum output tokens) at the highest relevant service tier. If committed spend plus active reservations would exceed a cap, kman returns `spend_cap_reached`. On response completion, actual cost settles and the reservation releases.

**What is charged:**

| Response | Charge |
|---|---|
| Reports usage | Reported usage at reported model, tier, and cost, regardless of HTTP status. |
| Non-2xx with no usage | Nothing. |
| 2xx with no usage | Entire reservation, marked **estimated**. |
| Broken stream or client disconnect | Entire reservation, marked **estimated**, even if partial usage arrived. |
| No response | Nothing. |
| `count_tokens`, `input_tokens`, `moderations` | Nothing (exempt routes). |

`GET /admin/v1/keys/{id}` reports `cost_micro` and `estimated_micro` separately.

**Refusals on a capped (or model-allowlisted) key.** Unmeterable requests are refused rather than forwarded unmetered: `unmetered_request` when `model` cannot be determined or the upstream is `generic`, and `unknown_model_price` when no price exists for the model (configurable via **Pricing → Overrides** or `PUT /admin/v1/pricing/overrides`).

**Store health and limits.** Spend buffers in memory and flushes every 5 seconds and on shutdown. If flushing fails for 60 seconds, capped keys fail closed with `store_unavailable`. Input reservation uses `bytes / 4`; very dense payloads (code, CJK/rare scripts, emoji) can under-estimate input tokens up to ~3x while in flight. See [Threat model](../THREAT-MODEL.md).

## The errors an app sees

Every proxy error uses OpenAI-shaped JSON and sets the `X-Kman-Error` header.

| Status | Code | When |
|---|---|---|
| 401 | `invalid_key` | Missing key, malformed token, bad checksum/secret, or unknown id. |
| 401 | `key_expired` | Key expiry timestamp has passed. |
| 401 | `key_revoked` | Key has been revoked. |
| 403 | `key_disabled` | Key is disabled. |
| 403 | `path_not_allowed` | Request method/path matches no allowed rule. |
| 403 | `model_not_allowed` | Requested `model` is not allowed. |
| 403 | `address_not_allowed` | Client IP or GeoIP country is outside the key's lock. |
| 403 | `unmetered_request` | Request cannot be metered on a key requiring metering. |
| 403 | `unknown_model_price` | Capped key requested a model without a price entry or override. |
| 403 | `spend_cap_reached` | Request would exceed daily or monthly cap. |
| 413 | `request_too_large` | Request body exceeds 32 MiB. |
| 429 | `rate_limited` | Key `rpm_limit`, address invalid-key throttle, or body memory cap reached (`Retry-After`). |
| 502 | `upstream_unavailable` | Upstream network failure or disallowed redirect. |
| 503 | `store_unavailable` | Spend persistence unhealthy (`store_unavailable`). |

Errors returned by the upstream provider itself pass through unchanged.
