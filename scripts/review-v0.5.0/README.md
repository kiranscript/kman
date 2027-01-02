# Probes of the security review of v0.5.0 (Node.js port)

Reusable live probes run during [the v0.5.0 security review](../../docs/security-review-v0.5.0.md), in addition to the v0.4.0 browser-boundary probes in [`scripts/review-v0.4.0/`](../review-v0.4.0/README.md). Each script starts a throwaway `kman` install in a temporary directory, runs its checks against the compiled single-file executable, and cleans up after itself.

```sh
npm --prefix server run build
python3 scripts/review-v0.4.0/auth_and_boundary_probes.py server/build/kman
python3 scripts/review-v0.4.0/stream_probes.py server/build/kman
python3 scripts/review-v0.5.0/node_port_probes.py server/build/kman
sh scripts/record-network.sh server/build/kman
```

| Script | What it checks |
|---|---|
| `node_port_probes.py` | SEA & Node runtime boundary (`NODE_OPTIONS`, `NODE_*` env stripping, `OPENSSL_CONF`, refused `--node-options`, safe mode `--node-options=--jitless`, `SIGUSR1` immunity, Linux `RLIMIT_CORE=0` and `Dumpable: 0`); raw HTTP/2 lowercase/unsafe `:method` refusal over TLS (`trace`, `connect`, `get`, `post`, `TRACE`); multi-`Location` 3xx redirect bypass blocking and collapsing; arbitrary `X-Forwarded-*` stripping; cap-only strict `model` parsing and cross-endpoint output-limit reservation defense; unread-body early-refusal socket close on `/admin/v1`, `/ui/api`, `/kman/healthz`, and `/kman/readyz`; `/ui/api/v1/events/stream` removal (`404`); `HEAD` stream-slot non-leak on `/ui/api/stream` and `/admin/v1/events/stream`; malicious SQLite backup rejection (`VIEW`, FTS5 `VIRTUAL TABLE`, injected/tampered `TRIGGER`, corrupt `settings` JSON pre-swap dry-run); and zero ambient `HTTP_PROXY`/`NODE_USE_ENV_PROXY` egress. |
