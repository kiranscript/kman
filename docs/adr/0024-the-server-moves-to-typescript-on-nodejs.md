# The server moves to TypeScript on Node.js, as two threads in one executable

Amends [ADR 0006](0006-module-map.md) (one Go package per module, one atomically swapped snapshot) and [ADR 0022](0022-embedded-react-dashboard-password-auth-and-persistent-sessions.md) (the dashboard embedded in a Go binary) ([#297](https://github.com/kiranscript/kman/issues/297)).

kman was written in two languages: Go for the server, its tests and its tools, TypeScript for the dashboard. For one maintainer that meant two toolchains, two dependency trees, and API types that existed twice. The server is ported to TypeScript, so the project is one codebase. The owner accepts a larger install to get it. An operator or an app sees no difference: the same commands, ports, tokens, `kman.yaml`, database, admin API and dashboard, and no separate Node to install.

The Node server lives in `server/`, beside the Go code. Until cutover the Go build stays the released kman, and Go takes only fixes, security updates and price data. Go and Node servers never run together as one kman.

## What the spike showed

A throwaway gateway measured the riskiest part first, against limits fixed before the run ([#299](https://github.com/kiranscript/kman/issues/299); branch [`spike/node-gateway`](https://github.com/kiranscript/kman/tree/spike/node-gateway/spike), never merged). One laptop, Node 26.13.1 against Go 1.27.5, the same mock upstream. The limit was 5 ms added at p99.

| Condition | Added per chunk, p99 | Added to first byte, p99 |
|---|---|---|
| Fast mode, 128 streams | 0.18 ms | 0.48 ms |
| Fast mode, 128 streams, with a backup and heavy dashboard reads | 3.66 ms faster than Go | 5.52 ms faster |
| Safe mode, 32 streams | 0.41 ms | 1.71 ms |
| Safe mode, 32 streams, with a backup and heavy dashboard reads | 3.54 ms faster than Go | 2.35 ms faster |

- **It failed once.** The limit for fast mode was first set at 256 streams. With a backup and heavy reads running, Node added 11.85 ms per chunk and 29.36 ms to the first byte there. The owner lowered the measured load to 128 streams, and the published target drops with it. kman does not refuse streams above it.
- **Safe mode does not carry 256 streams.** A typical chunk waits 26 to 33 ms there, and p99 is 146 to 225 ms.
- **The rest held:** every recorded response cost the same as in Go, to the microdollar; a capped key never passed its cap; a request sent after a revoke was answered was always refused; and the executable started on all six targets.
- **The spike left things out:** rate limits, locks, detection, body timeouts and HTTP/2. The finished server is measured again before cutover ([#324](https://github.com/kiranscript/kman/issues/324)).

## Two threads

One process has two threads that matter, and they share no memory:

- **The gateway thread** owns the proxy listener, the registry snapshot, the limiter, the spend reservations and the live credentials. It does no database work.
- **The control thread** owns the database, `admin`, `detect`, `alerts`, and the admin and dashboard listeners. Backups run on a third thread of their own, or a revoke would wait for one.

A dashboard query or a backup therefore can't hold up a proxied request. The threads only send each other messages, under these rules:

- **A mutation is answered once the gateway has applied it.** The control thread commits the transaction, sends the new snapshot, and waits for the gateway to confirm. That keeps "takes effect on the next request" true.
- **Spend goes to the control thread as increments.** If saves fail, or go unconfirmed for 60 seconds, capped keys fail closed.
- **Events use a bounded queue with a priority lane.** The request path never waits on it, and drops are counted.
- **If either thread dies, kman exits with an error**, so that a supervisor restarts it. An error in one request stays in that request.

## Fast mode and safe mode

V8 compiles code while it runs, which needs memory that is both writable and executable. The packaged systemd unit forbids that (`MemoryDenyWriteExecute=yes`), and a normal Node build crashes under it. **Safe mode** switches the compiler off (`--node-options=--jitless`). It costs CPU, and latency under heavy load.

- The packaged Linux service runs in safe mode and keeps every restriction it has today. Fast mode is a documented opt-in there that gives up that one restriction.
- An operator's own copy of the Go unit forbids that memory and doesn't ask for safe mode. So `/usr/bin/kman` in the packages is a small launcher that asks for it when it finds the memory forbidden. No unit has to be edited, and no restriction is lifted.
- Everywhere else kman runs in fast mode, because nothing there forbids it. Both modes are the same executable.
- Safe mode can be asked for only on the command line. `NODE_OPTIONS` loads nothing into kman, and `SIGUSR1` opens no debugger.

## What changes in the earlier decisions

**In ADR 0006**, the modules, their jobs and the import rule stay.

- A module is a folder under `server/src/`, not a Go package. `server/gates/` checks the rule against TypeScript's imports. A type counts as an import, as it does in Go.
- `server/src/main.ts`, `cmd/` (commands) and `run/` (the threads and the messages between them) are the composition root. They may import any module, and no module may import them.
- The snapshot is still immutable and read without locks. It is replaced by a message from the control thread, not by an atomic pointer.
- `server/src/token/` stays a zero-internal-dependency leaf and holds the small shared cross-module leaf helpers (`address`, `http`, `sse`, `json`, `log`, `text`, `time`, `url`) alongside ADR 0001 token types. `server/gates/imports.ts` enforces that `token` imports no other module, and `server/gates/offline.ts` walks transitive file-level imports so offline modules (`pricing`, `policy`) may import pure helpers from `token/` without pulling in `token/http.ts` (`node:http2`).
- `sessions` is not carried over. It is an empty placeholder in Go, and realtime comes after the port.

**In ADR 0022**, the dashboard is carried inside the Node executable, and takes its API types from the server's own definitions. Those still generate the OpenAPI document. Sign-in, sessions, step-up and the content security policy do not change.

## Considered options

- **Stay on Go.** The better server on the numbers: half the memory, more requests a second, and 256 streams. Rejected because two languages cost the only maintainer more than that is worth here.
- **Several gateway threads.** Rejected: caps and revokes are exact because one thread owns them.
- **Turn off `MemoryDenyWriteExecute` in the package.** Rejected as the default: it would weaken the protection of real keys for speed most installs don't need.
- **Bun or Deno.** Rejected: Node has HTTP, TLS, SQLite, Argon2id, threads and single-file builds built in, with long-term support.

## Consequences

- An install is 92 to 152 MB on disk and 37 to 47 MB to download, against 28 MB and 15 MB. The limits are 160 MB and 60 MB ([sizes](../releasing.md#sizes-of-the-node-build)).
- Linux builds need the system's C and C++ libraries, and musl systems such as Alpine are supported only through the container image.
- kman ships its own Node. The version is pinned in `server/package.json`, a daily job proposes updates, and a Node security release that affects kman means a kman release.
- Dependencies are few, pinned exactly, and run no install scripts.
- No schema migration ships with cutover, so an operator can put the last Go release back. Deleting the Go code is the step that can't be undone, and waits until the Node release has run for two weeks without a rollback.
