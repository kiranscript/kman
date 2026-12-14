# Events and metrics

Every request kman handles produces one **event**: stored in SQLite, aggregated into hourly usage & rollup tables for dashboard charts, and counted in Prometheus metrics. Events record metadata only — never request/response payloads, headers, query strings, or secrets.

## What an event holds

Each event records timestamp, key ID (empty when no valid key prefix matched), client address (internally; gated in APIs as below), upstream, plain model ID, HTTP method and path (without query), HTTP status, refusal error code (if blocked), latency, byte counts, parsed token counts, calculated cost in microdollars (or unknown), estimation flag, and GeoIP country and ASN (when [GeoIP databases](geoip.md) are loaded).

- Forwarded calls record kind `request` (including `502 upstream_unavailable`).
- Proxy rejections record kind `blocked` with their error code.
- Requests hitting **disabled** or **canary** keys route through a dedicated priority event lane so alerts never queue behind normal traffic.

Events batch to SQLite every 5 seconds and on graceful shutdown, retained for `retention_events_days` (default 30 days) with hourly usage kept 400 days ([Retention](backup.md#retention)). If writes fail temporarily, up to 10,000 events stay buffered in memory before dropping the oldest (`kman_events_lost_total`).

## Prometheus metrics

| Metric | Labels | Meaning |
|---|---|---|
| `kman_requests_total` | `key_id`, `upstream_id`, `status_class` | Forwarded requests by status class (`2xx`, `4xx`, `5xx`, `none`) |
| `kman_blocked_requests_total` | `key_id`, `code` | Blocked requests by error code |
| `kman_tokens_total` | `key_id`, `type` | Tokens (`input`, `output`, `cached`, `cache_write`, `audio_input`, `audio_output`) |
| `kman_cost_usd_total` | `key_id` | Cost in USD including estimates |
| `kman_unpriced_requests_total` | `key_id` | Forwarded calls with unknown cost |
| `kman_events_dropped_total` | `lane` | Events dropped on full in-memory queues (`ordinary`, `priority`) |
| `kman_event_queue_depth` | | Pending events awaiting store persistence |
| `kman_event_subscriber_dropped_total` | `subscriber` | Events dropped for slow SSE stream subscribers |
| `kman_events_written_total`, `kman_event_write_failures_total`, `kman_events_lost_total` | | Store persistence health counters |
| `kman_price_data_age_seconds` | | Age of embedded pricing table in seconds |

**Queue overflow never blocks proxy requests:** kman drops telemetry rather than stalling caller traffic.

### Scraping `/metrics`

Scrape `/metrics` on the admin listener using an admin token:

```sh
curl -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" http://127.0.0.1:8081/metrics
```

Or enable an unauthenticated private metrics listener in `kman.yaml`:

```yaml
metrics_listen: 127.0.0.1:9090
```

Keep `metrics_listen` strictly on loopback or a private network: metrics expose key IDs and spend figures without authentication. Restart kman after modifying `kman.yaml`.

## Which addresses used a key

A key's **Callers** table (`/ui/keys/<id>` and `GET /admin/v1/keys/{id}/callers` / `/clients`) aggregates caller addresses over stored events (newest first: request count, blocked count, first/last seen, GeoIP country/ASN, and spend).

Client IP addresses are personal data and are omitted from dashboard views and admin API responses by default. Toggle `expose_client_addresses` under **Settings → Runtime settings** (requires password step-up in the dashboard) or via the Admin API:

```sh
curl -sfS -X PATCH "$KMAN_ADMIN_URL/admin/v1/settings" \
  -H "Authorization: Bearer $KMAN_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"expose_client_addresses":true}'
```

Changes are audited. Requests arriving over Unix sockets carry no remote address.
