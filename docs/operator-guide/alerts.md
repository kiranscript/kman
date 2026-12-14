# Alerts

kman notifies you when something important happens through an **alert channel**: Slack, or a signed JSON webhook bridging to your tooling. Alerts contain key names, identifiers, counts, and metadata — never raw secrets or request/response bodies.

kman sends nothing until you configure a channel, and only to addresses you explicitly provide ([ADR 0008](../adr/0008-no-network-call-unless-configured.md)).

## Add a channel

Open **Alerts** (`/ui/alerts`) in the [dashboard](dashboard.md) (or call `/admin/v1/channels` in the [admin API](../admin-api/README.md)):

- **Kind:** `slack` (Slack incoming webhook URL) or `webhook` (signed `POST` JSON).
- **URL:** must use `https://` (`http://` is accepted only for loopback `localhost` / `127.0.0.1` / `::1` for local bridges). kman seals the URL under the master key and never reveals it again; listings show only its host.
- **Minimum severity:** `low`, `medium` (default), `high`, or `critical`.
- **Lifecycle alerts:** enabled by default (`lifecycle_alerts: true`) to include spend threshold, projection, expiry, and refused-credential warnings.

Use **Test** (`POST /admin/v1/channels/{ref}/test`) to verify delivery immediately regardless of `min_severity`. Errors report failure reasons (e.g., HTTP status or 10s timeout) without exposing the URL. Adding or deleting a channel requires step-up password confirmation in the dashboard, writes an audit entry, and alerts existing channels at `high` severity (a deleted channel receives one final notification before removal).

Without a configured channel, kman still records every leak and incident internally, and prompts you in the dashboard until a channel exists.

## What raises an alert

| Producer | Severity | When |
|---|---|---|
| **Audit log** | varies below | Every admin/dashboard state change |
| **Disabled key use** | high | A request arrived carrying a disabled key |
| **Canary key use** | critical | A request used a [canary key](canaries.md) (first fire after arming, then at most once per 10 minutes while triggered) |
| **Incident** | incident severity | An [incident](incidents.md) opened or escalated (higher severity, new rule, or active again after 1h quiet); `high`/`critical` use the priority queue |
| **Spend warnings** | medium, high at 100% | Key spend hits thresholds of a cap or soft budget, or monthly projection crosses the limit |
| **Key expiry** | medium, then high | Key is 7d or 1d away from expiry, or has expired |
| **Refused credential** | high | Upstream answered `401` to kman's stored provider credential |

Audit severities commit in the same database transaction as the change:

- **high:** `admin_token.*`, `credential.compromise`, `key.revoke`, `alert_channel.create|delete`, `data_key.rekey`, `data.restore`
- **medium:** `key.disable|enable|rotate`, `canary.reset`, `incident.resolve|this_was_me`, `known_source.create`, `credential.create|update|delete`, `backup.create`, `data.prune`
- **low:** `key.create|update`, `canary.create|update`, `incident.acknowledge`, `known_source.delete`, `upstream.*`, `settings.set`, `price_override.*`

With default `min_severity: medium`, channels hear the first two tiers. Repeated disabled-key uses coalesce to at most once every 10 minutes per key with suppression counts.

An `incident` alert indicates whether it opened or escalated, its severity, key id/name, rules triggered, and observed evidence (for [location rules](incidents.md#location-rules), the new place plus typical places). Note: **Alerting** never echoes request payload content.

## Warnings

Spend, expiry, and refused-credential alerts are **lifecycle warnings**, controlled by `lifecycle_alerts` and `min_severity`.

- **Spend thresholds.** Keys warn at **50, 80, and 100 percent** of daily/monthly caps by default (`soft_budget_defaults` in **Settings**, or per-key `soft_budget_percents`). Crossing multiple thresholds between checks emits a single alert for the highest threshold reached; each threshold fires **once per period**. Soft budgets (`daily_budget_micro`, `monthly_budget_micro`) work even without caps. See [Soft budgets and warnings](../policy.md#soft-budgets-and-warnings).
- **Monthly projection.** Alerts once per month when spend to date plus the last 7 full days' daily average projected over remaining days would exceed the monthly cap or soft budget (suppressed after 100%).
- **Key expiry.** Active non-canary keys warn 7 days before expiry (`medium`, skipped if created with TTL <= 7d), 1 day before (`high`), and on expiration (`high`). Extending `ttl_seconds` resets the warning schedule.
- **Refused credential.** Fires once per hour per upstream when the provider rejects kman's real key with HTTP `401`. Rotate the key at the provider first, then update it on **Upstreams & Credentials**.

Spend and expiry checks run at startup and every minute against flushed meter totals (within ~5 seconds of live traffic).

## Dashboard links and signed webhooks

When `dashboard.url` is configured in `kman.yaml`, incident alerts link straight to `/ui/incidents/<id>`.

```yaml
dashboard:
  url: https://kman.example.com
```

Webhook channels receive a one-time signing secret (`kmwhsec_` + 64 hex chars) at creation and deliver JSON `POST` payloads signed with `X-Kman-Signature` (`v1=` + hex HMAC-SHA256 of `<X-Kman-Timestamp>.<body>`), `X-Kman-Timestamp`, and `X-Kman-Delivery` (idempotent outbox delivery ID).

```python
import hmac, hashlib

def verify(secret: bytes, timestamp: str, body: bytes, signature: str) -> bool:
    mac = hmac.new(secret, timestamp.encode() + b"." + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest("v1=" + mac, signature)
```

If you lose a webhook signing secret, remove and recreate the channel.

## Delivery guarantees and retries

Alerts write to a durable SQLite outbox (`alert_outbox`) drained by per-channel background workers:

- **Restart durability:** undelivered alerts survive restarts and deliver once kman starts again.
- **Channel isolation:** each HTTP delivery times out at 10s; one slow/hung endpoint never delays other channels.
- **Exponential backoff:** transient failures (`408`, `429`, `5xx`, network error) retry starting at 5s up to 15m (respecting `Retry-After`) for up to 24 hours; non-retryable `4xx` or redirects (never followed) stop immediately.
- **Outbox visibility:** **Alerts** (`/ui/alerts`) and `GET /admin/v1/channels` report pending and failed counts plus the latest non-secret error per channel.
- **At-least-once semantics:** deduplicate on `X-Kman-Delivery`. Delivered rows are pruned after 30 days ([Retention](backup.md#retention)).
