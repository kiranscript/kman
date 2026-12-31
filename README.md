# kman

**A self-hosted proxy that shows you where your API keys are used, alerts you to signs of a leak, and lets you cap, rotate, or kill a leaked key in one click.**

An API key for OpenAI or Anthropic, pasted into an app, a CI job, or a laptop, is a bearer token for your credit card. When it leaks you usually learn about it from the bill. kman sits between your apps and the provider and holds the real key. Each app gets its own **virtual key**, and kman records which key each request used, from where, and by what client. When a key turns up somewhere new, or a planted decoy is touched, kman raises an incident and notifies the [alert channels](docs/operator-guide/alerts.md) you configure. You can pause, rotate, or kill that virtual key from the web dashboard without touching the real key or any other app.

```
 your app ──(kmn_… virtual key)──▶  kman  ──(real key)──▶  OpenAI, Anthropic, …
                                      │
              who used which key, from where, and by what · canaries · incidents
```

- **See where a key is used.** The [dashboard](docs/operator-guide/dashboard.md) shows each country, network provider (ASN), and client (`openai-python/3`, `curl/8`) a key has been used from, with when each first and last appeared, counting refused requests too; per-IP caller addresses appear once you enable `expose_client_addresses` in **Settings**. Countries and ASNs use a local [GeoIP database](docs/operator-guide/geoip.md) downloadable with one click. Live events stream continuously in the browser.
- **Catch a leak.** [Canary keys](docs/operator-guide/canaries.md) are decoy keys to plant in a repository, wiki, or CI secret; any use against kman raises a critical alert naming where it was planted and where the request came from. After a key's learning period (7 days by default), a first use from a new country, ASN, network, or client opens an incident; false alarms can be resolved and promoted to **Known sources** directly from the incident page.
- **Find a key that got out.** [Configs for gitleaks, Betterleaks, and trufflehog](docs/operator-guide/scan.md#other-secret-scanners) teach secret scanners to detect `kmn_` virtual and child keys offline.
- **Kill or rotate it in one click.** Disable or revoke a virtual key from the dashboard (effective on the very next request), rotate a leaked key while resolving its incident, or handle a compromised provider credential by replacing it and rotating all dependent virtual keys atomically. Every virtual key expires (90 days by default, bounded by `max_key_lifetime` of 365 days).
- **Spend caps bound the loss.** kman prices each response as it passes and refuses a request that would exceed a key's daily or monthly cap, so a leaked key can spend only what you allow. Requests kman cannot meter are refused on capped keys, never forwarded unmetered.
- **Drop-in.** The official OpenAI and Anthropic SDKs, `curl`, and anything that accepts a base URL and bearer key work with no code changes. Streaming works. See [Snippets](docs/sdks.md).
- **Private and sealed.** Real keys are encrypted under a master key stored outside the data directory, never shown after entry, and never logged. Listeners bind to `127.0.0.1` by default, and kman makes no outbound calls unless configured (no telemetry, no automatic update checks). Built as one self-contained executable (TypeScript on an embedded, pinned Node.js runtime — no separate Node install required) carrying the React dashboard, with signed releases, provenance attestations, SBOMs covering the runtime and bundled packages, Argon2id password auth, persistent revocable sessions, step-up confirmation, and an audited change log.

## Quickstart

On Linux or macOS, run:

<!-- quickstart:begin -->

```sh
curl -fsSL https://raw.githubusercontent.com/kiranscript/kman/main/install.sh | sh
kman
```

<!-- quickstart:end -->

On Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/kiranscript/kman/main/install.ps1 | iex
kman
```

Running `kman` automatically initializes an install if needed, starts the proxy (`127.0.0.1:8080`) and web dashboard (`127.0.0.1:8081`), and opens your browser to the guided setup wizard:

1. Choose your operator password.
2. Add your first upstream and provider API key.
3. Mint a virtual key and copy the `OPENAI_BASE_URL` / `OPENAI_API_KEY` snippet.
4. Optionally configure a Slack or signed webhook alert channel.

[The quickstart](docs/quickstart.md) walks through every step; CI runs the Linux/macOS flow end-to-end. Want to inspect a simulated week of traffic and an active leak incident before touching a real key? Run `kman demo`.

## Availability

kman sits in the request path by design: it can only swap in the real key, enforce caps, revoke on the next request and see where a key is used if every request passes through it. So **apps that use a virtual key fail closed while kman is down**, and kman never falls back to handing them a real key. The proxy listener answers `GET /kman/readyz` for monitors, load balancers and container health checks (`kman healthcheck` in the image). [Availability, health checks and break-glass](docs/operator-guide/availability.md) covers what apps see during an outage and how to keep one running with a short-lived provider key.

## Programmatic automation

Every operational capability is available in the embedded browser dashboard and over the bearer-authenticated HTTP [admin API](docs/admin-api/README.md) (`Authorization: Bearer kma_…`), backed by an OpenAPI 3.1 schema. The CLI stays minimal (`kman`, `serve`, `service`, `healthcheck`, `reset-password`, `demo`, `keygen`, `version`). See [CLI reference](docs/cli.md).

## Documentation

| | |
|---|---|
| [Quickstart](docs/quickstart.md) | One-command install to a metered virtual key in two minutes. |
| [Using kman from your code](docs/sdks.md) | `curl`, OpenAI and Anthropic SDKs, and preset environment variables. |
| [Keys, policy and spend](docs/policy.md) | Caps, soft budgets, allowlists, rate limits, expiry, metering, and proxy errors. |
| [The dashboard](docs/operator-guide/dashboard.md) | Onboarding wizard, password auth, persistent sessions, step-up checks, SSH tunnels, and `kman demo`. |
| [Operator guide](docs/operator-guide/README.md) | Install per platform, key sources, OS services, systemd, Docker Compose, TLS reverse proxies, health checks and outages, backup/restore/rekey, upgrade. |
| [Admin API reference](docs/admin-api/README.md) · [CLI reference](docs/cli.md) | Generated from source; CI fails when stale. |
| [Price data](docs/price-data.md) | Built-in model pricing, custom overrides, and staleness. |
| [Threat model](THREAT-MODEL.md) · [Security policy](SECURITY.md) · [Verify a release](docs/verify.md) | Security boundaries, session hardening, and SLSA/cosign verification. |
| [Changelog](CHANGELOG.md) · [Spec](SPEC.md) · [Glossary](GLOSSARY.md) · [Decisions](docs/adr) | Release history, design invariants, domain vocabulary, and ADRs. |

## Install

Shell installer (`install.sh`) for Linux and macOS, PowerShell installer (`install.ps1`) for Windows (amd64 & arm64), release archives, Homebrew, Scoop, winget, `.deb`/`.rpm`, and Docker images: see [Install](docs/operator-guide/install.md). Linux binaries require `glibc >= 2.28`, `libstdc++`, `libgcc`, and `libatomic`; on musl systems such as Alpine, use the Docker image. Every release is built reproducibly from a signed workflow, attested, and verifiable: [verify it](docs/verify.md).

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md). Security fixes in the bundled Node.js runtime ship as kman releases ([details](SECURITY.md#bundled-nodejs-runtime-updates)).
