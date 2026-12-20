# Availability, health checks and break-glass

kman sits in the request path on purpose. Each of its guarantees depends on seeing every request: swapping a `kmn_…` virtual key for the real key, refusing a request before it goes over a cap, making a revocation apply to the very next request, recording where each request came from, and catching a canary. [ADR 0005](../adr/0005-child-keys-not-provider-ephemeral-tokens.md) explains why kman never hands an app a real credential instead.

As a result, **an app that uses a virtual key stops working while kman is down.** It fails closed, and that is the right default: the only way to keep the app running without kman is to put a real key in it, which is the risk kman exists to remove. This page covers how to tell whether kman is healthy, and what to do during an outage.

## What an app sees

| kman is… | The app sees |
|---|---|
| Stopped, or unreachable | A connection error from its SDK (`connection refused` or a timeout). Some SDKs retry a few times before they give up. |
| Running, but its store has failed to save spend for 60 seconds | `503 store_unavailable` on keys with a spend cap. Keys without a cap keep working ([Keys, policy and spend](../policy.md#spend-and-caps)). |
| Running and ready | Normal answers from the provider. |

## Health checks

The proxy listener (`127.0.0.1:8080` by default) serves two routes that take no key:

| Route | Answers `200` when | Otherwise |
|---|---|---|
| `GET /kman/healthz` | The process is serving HTTP. | No answer. |
| `GET /kman/readyz` | kman can serve: the master key is loaded, the store accepts a write transaction, and spend has not failed to reach the store for 60 seconds. | `503`. |

Both routes also take `HEAD`. They sit under `/kman/` so that they never hide one of an upstream's own paths: every other path on the proxy listener goes to the key's upstream. The readiness body names each check and nothing else (no keys, upstreams, paths or error text):

```json
{"status":"not_ready","checks":{"master_key":"ok","store":"failing","spend_flush":"ok"}}
```

kman logs the reason, including the store's error, when the answer changes. To bound what an unauthenticated caller can make kman do, it probes the store at most once a second and reuses that answer in between. The probe gives up after 2 seconds, so a store that hangs reports `failing` instead of holding the check open.

Use `/kman/readyz` for anything that decides whether to send traffic to kman or fail it over: load balancers, uptime monitors and failover scripts. Use `/kman/healthz` only to decide whether to restart the process.

### `kman healthcheck`

The container image has no `curl`, so kman checks itself. [`kman healthcheck`](../cli.md#kman-healthcheck) reads `kman.yaml`, asks the proxy listener's `/kman/readyz`, prints `ready` and exits `0`, or prints the answer to stderr and exits `1`. It dials an unspecified listen address (`0.0.0.0`) on loopback. `--live` asks `/kman/healthz` instead, and `--url` names the address outright, for example when TLS on the proxy listener uses a certificate for a host name:

```sh
kman healthcheck --url https://kman.internal.example:8080/kman/readyz
```

The [Docker image](docker.md) runs `kman healthcheck` as its `HEALTHCHECK`, every 30 seconds, and the [Compose example](../../examples/compose/compose.yaml) spells it out, so another service can wait on it with `depends_on: { kman: { condition: service_healthy } }`. The built-in check runs with no flags, so it fails when the proxy listener uses TLS with a certificate that does not name `127.0.0.1`, or when `kman serve` runs with a `--config-dir` other than the default: override it with `--url` (or `--config-dir`) in your Compose file or with `docker run --health-cmd`. The systemd unit restarts kman when it exits (`Restart=on-failure`). A process that is running but stuck shows up as a failing `/kman/readyz`: point your monitor at it.

## Break-glass: when kman is down and an app must keep running

Try to get kman back first. Restarting is usually enough: `kman service start`, `systemctl restart kman`, or `docker compose restart kman`. Then check with `kman healthcheck` and read the log for the reason.

If kman cannot come back soon and the app cannot wait, point the app at the provider directly with a **short-lived real key**. kman sees none of this traffic: it has no caps, no record of where the requests came from, no incidents and no canaries. Keep the window short.

1. **Make a new key at the provider** for this app alone. Do not reuse the credential kman holds: revoking it later would break kman too. Where the provider allows it, give the key an expiry, put it in its own project or workspace with a low budget or spend limit, and note when you made it.
2. **Point the app at the provider.** Unset the base URL, so the SDK uses its default, and set the API key to the new real key:

   ```sh
   unset OPENAI_BASE_URL                # or ANTHROPIC_BASE_URL
   export OPENAI_API_KEY=sk-…           # the break-glass key, never a kmn_ key
   ```

   Restart the app. Change only the apps that cannot wait: every other app keeps failing closed until kman is back.
3. **Switch back once kman is ready.** When `kman healthcheck` prints `ready`, set the base URL and the `kmn_` virtual key back, and restart the app. Its requests then show up in the dashboard's Live Feed again.
4. **Delete the break-glass key at the provider.** Delete it rather than leave it unused: it was a real key in an app's environment, and it may have reached logs, shell history or a CI secret. Check the provider's usage page for that key over the outage window.

kman deliberately has no automatic fail-open. A fallback that hands apps a real key when kman is down is the same leak kman exists to prevent, and an attacker who can take kman down would get it on demand.

## A standby instance

There is no supported way to run a second kman yet. Do not run two active instances on copies of one database: spend reservations live in each process's memory and the store is a local SQLite file, so each would enforce caps on its own, and together they could spend past them. An active/passive setup (a warm standby with a replicated database, failed over on `/kman/readyz`) is tracked in [#285](https://github.com/kiranscript/kman/issues/285). Until then, keep [backups](backup.md) so you can restore onto another machine.
