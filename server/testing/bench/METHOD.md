# Node server load benchmark

Ported from the `#299` spike harness to measure the finished Node executable against the Go executable under the ADR 0024 limits.

## Method

- **Binaries**: `KMAN_NODE_BIN` (defaults to `server/build/kman`) and `KMAN_GO_BIN` (built from `cmd/kman`).
  - Fast mode runs `kman serve --config-dir <config>`.
  - Safe mode prepends `--node-options=--jitless`.
- **Fixture**: A single install with an OpenAI-profile TLS mock upstream, 520 capped virtual keys, and 400,000 seeded events across `events`, `usage_hourly`, `caller_buckets`, and `spend_daily`. Every run works on a fresh copy of the install so one run never sees what another wrote.
- **Load**: 3 HTTPS HTTP/1.1 mock upstream processes (`reusePort: true`) and 4 load generator processes. Each concurrent stream sends ~4 KB OpenAI chat requests expecting 100 SSE events spaced 20 ms apart ending with usage and `[DONE]`. Warm-up of 3 s is discarded.
- **Busy condition**: Adds 1 loop streaming `POST /admin/v1/backup` (checking the SQLite header and discarding the body) and 2 loops running the heaviest `/admin/v1` reads (`usage` daily/hourly, `keys/{id}/clients`, `keys/{id}/callers`, `events?limit=200`, and `keys/{id}/policy-preview`).
- **Rounds**: Alternating order (`go` then `mode`, then `mode` then `go`). Every round reports chunk delay (`p50`, `p99`, `p99.9`, `max`), first-byte latency (`p50`, `p99`), CPU seconds, idle/peak RSS, start latency, and completed backups/reads.

## Limits (ADR 0024)

| Mode | Streams | Condition | Window | Limit (`median(Node p99 - Go p99)`) |
|---|---:|---|---:|---:|
| `fast` | 128 | idle | 10 s | <= 5 ms (chunk and first byte) |
| `fast` | 128 | busy | 10 s | <= 5 ms (chunk and first byte) |
| `safe` | 32 | idle | 20 s | <= 5 ms (chunk and first byte) |
| `safe` | 32 | busy | 20 s | <= 5 ms (chunk and first byte) |

Any incomplete or non-200 response voids the run (exit 1). Direct runs (no proxy) are also printed alongside the SPEC v1.0.0 targets (`p50 < 1 ms`, `p99 < 5 ms` at 128 concurrent in fast mode).

## Usage

```sh
# Full 4-condition gate (used in CI bench-node job):
KMAN_GO_BIN=/path/to/kman-go KMAN_NODE_BIN=server/build/kman \
  node server/testing/bench/bench.ts --gate --rounds 5 --limit 5

# Single condition:
KMAN_GO_BIN=/path/to/kman-go KMAN_NODE_BIN=server/build/kman \
  node server/testing/bench/bench.ts fast 128 busy --rounds 5
```

Do not run latency measurements under `nice -n 10` or while other heavy jobs are active.
