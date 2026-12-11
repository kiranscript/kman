# kman

**A self-hosted proxy that shows you where your API keys are used, alerts you to signs of a leak, and lets you kill a leaked key in one command.**

An API key for OpenAI or Anthropic, pasted into an app, a CI job or a laptop, is a bearer token for your credit card. When it leaks you usually learn about it from the bill. kman sits between your apps and the provider and holds the real key. Each app gets its own **virtual key**, and kman records which key each request used, from where and by what. When a key turns up somewhere new, or a planted decoy is touched, kman raises it, and sends it to the [alert channels](docs/operator-guide/alerts.md) you add (`kman channel add`). One command then stops that virtual key without touching the real key or any other app.

```
 your app ──(kmn_… virtual key)──▶  kman  ──(real key)──▶  OpenAI, Anthropic, …
                                      │
              who used which key, from where, and by what · canaries · incidents
```

- **See where a key is used.** `kman key places my-app` lists each country, network provider (ASN) and client (`openai-python/3`, `curl/8`) a key has been used from, with when each first and last appeared, counting refused requests too; each network is listed once you turn client addresses on. Countries and ASNs need a [GeoIP database](docs/operator-guide/geoip.md). `kman events --follow` shows requests as they happen. [Commands](docs/cli.md#kman-events).
- **Catch a leak.** `kman canary create` makes a decoy key to plant in a repository, a wiki or a CI secret; its use against kman raises a critical alert naming where it was planted and where the request came from. A real key's first use from a new country, ASN, network or client, after its learning period (7 days by default), opens an incident; a new network is low severity, below a channel's default threshold of medium, and countries and ASNs need GeoIP. `kman incidents` lists them; `kman incident this-was-me` clears a false alarm. [Canary keys](docs/operator-guide/canaries.md).
- **Find a key that got out.** `kman scan` searches files and git history for kman keys, offline, and says which key each is. No other secret scanner detects them by default; [configs for gitleaks, Betterleaks and trufflehog](docs/operator-guide/scan.md#other-secret-scanners) teach them to.
- **Kill it in one command.** `kman key rotate my-app --incident 3` replaces a key's secret and resolves the incident; `kman key disable` and `kman key revoke` stop it from the next request; if the real key itself leaked, revoke it at the provider first, which is what stops the thief; `kman credential compromise` then replaces it in kman and rotates every virtual key on it in one step. Every virtual key also expires (after 90 days by default, and never later than the maximum key lifetime, 365 days by default); none lasts for ever.
- **Spend caps bound the loss.** kman prices each response as it passes and refuses a request that would take a key over its daily or monthly cap, so a leaked key can only spend what you allowed. A request kman can't meter is refused on a capped key, never forwarded unmetered.
- **Drop-in.** The official OpenAI and Anthropic SDKs, curl, and anything that takes a base URL and a key work with no other change. Streaming works. [Snippets](docs/sdks.md).
- **Private and sealed.** Real keys are encrypted under a master key that is never kept in the data directory, never shown after entry, and never in a log. Both listeners bind to `127.0.0.1`, and kman makes no network call you didn't ask for: no telemetry, no update checks. Client addresses stay out of the admin API unless you turn them on. One static binary, signed releases with provenance and SBOMs, and every change audited with who made it.

## Quickstart

On Linux or macOS, with an OpenAI API key to hand. `kman serve` stays in the foreground, so open a second terminal for the lines after it. [The quickstart](docs/quickstart.md) explains each line; CI runs exactly these.

<!-- quickstart:begin -->

```sh
curl -fsSL https://raw.githubusercontent.com/kiranscript/kman/main/install.sh | sh
kman init
kman serve
kman upstream add openai --preset openai
kman key create my-app --upstream openai
export OPENAI_BASE_URL=http://127.0.0.1:8080/v1
```

<!-- quickstart:end -->

Then paste the two `export` lines (`OPENAI_API_KEY` and `OPENAI_BASE_URL`) `kman key create` printed, and your app is talking to OpenAI through kman. **Or do it all in the browser:** after `kman serve`, run `kman`. It opens the [dashboard](docs/operator-guide/dashboard.md) on the next step, and says where the install stands. **To be told of a leak, add an alert channel** (in the dashboard, or `kman channel add ops --kind slack`): until then kman records it and tells nobody. `kman demo` shows a leak found and answered on a throwaway install before you trust kman with a real key.

## What v0.3.1 is, and is not

v0.3.1 is kman's first release. (Versions 0.1 and 0.2 were milestones, never tagged, and the v0.3.0 tag has no release.) It holds **Contain**: virtual keys, spend caps, address locks, allowlists, rate limits, expiry and a kill switch, in front of sealed credentials. It holds **the watching**: key places, the live event feed, the calling client, canary keys, incidents with their response loop, the location rules, Slack and webhook alerts (with soft-budget and expiry warnings), `kman scan`, and backup and restore. And it has **the dashboard**, the main way to use it: `kman dashboard` opens it, and [`kman demo`](docs/operator-guide/dashboard.md#try-it-first-kman-demo) shows it on fake data. The [changelog](CHANGELOG.md) lists everything.

Still to come: the rate and spend baselines and their spike rules, auto-disable and dry-run, `kman detection test`, Discord and ntfy alerts, a kman rule among the default rules of gitleaks or trufflehog (today each needs [a config](docs/operator-guide/scan.md#other-secret-scanners)), and realtime support.

kman is for people who run their own apps against LLM providers: a solo developer, a small team. It is **not** a hosted service, a multi-user system, or a defence against someone who already controls the machine it runs on. [The threat model](THREAT-MODEL.md) is explicit about what it protects and what it doesn't, and it draws on two security reviews: [of the core](docs/security-review-v0.1.0.md) and [of the dashboard](docs/security-review-v0.3.0.md).

## Other ways in

Everything the dashboard changes is also a [command](docs/cli.md). `kman tui` browses keys, exposure, audit activity and upstreams in a terminal, read-only.

## Documentation

| | |
|---|---|
| [Quickstart](docs/quickstart.md) | Nothing to a working, metered key in five minutes. |
| [Using kman from your code](docs/sdks.md) | curl, OpenAI and Anthropic SDKs, and every preset's variable and base URL. |
| [Keys, policy and spend](docs/policy.md) | Caps, allowlists, rate limits, expiry, what is charged, the errors an app sees. |
| [The dashboard](docs/operator-guide/dashboard.md) | Opening it, signing in over SSH, turning it off, what it can and cannot do, and `kman demo`. |
| [Operator guide](docs/operator-guide/README.md) | Install per platform, key sources, systemd, Docker and Compose, TLS behind a reverse proxy, upgrade. |
| [What the first milestone left out](docs/v0.1.0-scope.md) | As it stood before detection landed, and what to do meanwhile. |
| [CLI reference](docs/cli.md), [admin API reference](docs/admin-api/README.md) | Generated; CI fails if they are stale. |
| [Price data](docs/price-data.md) | Where prices come from, overrides, staleness. |
| [Threat model](THREAT-MODEL.md), [Security policy](SECURITY.md), [Verify a release](docs/verify.md) | |
| [Changelog](CHANGELOG.md), [Spec](SPEC.md), [Glossary](GLOSSARY.md), [Decisions](docs/adr) | |

## Install

`install.sh` for Linux and macOS, release archives (with macOS and Windows notes), Homebrew, `.deb` and `.rpm`, and a Docker image: [Install](docs/operator-guide/install.md). Every release is built by one workflow from a tag, signed, attested, and rebuildable: [verify it](docs/verify.md).

## Security

Please report a vulnerability privately: see [SECURITY.md](SECURITY.md).
