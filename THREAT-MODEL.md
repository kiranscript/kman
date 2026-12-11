# Threat model

What kman v0.1.0 is built to defend, against whom, how, and what it leaves to you. It draws on [the v0.1.0 security review](docs/security-review-v0.1.0.md), which read every module on the request path and the admin surface against the [invariants](SPEC.md#1-invariants), ran two end-to-end sessions, and tried the bypasses a reviewer would. Finding ids (S-1, M-3, L-4, …) are that review's. Report a vulnerability as [SECURITY.md](SECURITY.md) says.

## The one-line version

kman limits the damage of a **leaked virtual key** and keeps **real credentials** from reaching apps. It does not defend a machine that is already compromised, and it is not yet a detector: v0.1.0 contains a leak, it does not notice one.

## What kman protects

| Asset | Why it matters |
|---|---|
| **Upstream credentials** (the real OpenAI, Anthropic, … keys) | Whoever holds one can spend your money and read your data at the provider. |
| **The master key**, and the data key it wraps | It decrypts every credential in the data directory. |
| **Admin tokens** (`kma_…`) | An admin token changes anything: keys, credentials, caps. |
| **Virtual-key secrets** (`kmn_…`) | Each is a bearer token for what its policy allows. Only a hash is stored. |
| **Spend** | The money a key can cost you before it is stopped. |
| **The proxy's availability** | One abusive client should not take every app down. |

## Who we are defending against

| Actor | Has | The question |
|---|---|---|
| **A holder of a leaked virtual key** | The key; network access to the proxy | How much can they do, and how fast can you stop them? |
| **A buggy or compromised app** | Its own virtual key and whatever it can send | Can it exceed its policy, read a credential, or reach another app's key? |
| **A client with no key** | Network access to the proxy | Can it guess a key, or hold the proxy's connections and memory? |
| **A network observer** | Traffic between app and kman, or kman and the provider | Can it read a key? (Not without TLS: see *Assumptions*.) |
| **Someone with the data directory, a backup, or a copied volume** | `kman.db` and its copies | Can they read credentials? |
| **A local user of the same machine** | A shell, not root | Can they read the master key, the admin token, the database? |
| **Someone who tampers with a release, a dependency or the price data** | The supply chain | Can they ship code or numbers that weaken the above? |

**Not defended against:** an attacker with root on the host, or who can read kman's memory (a credential must be in memory to be sent upstream, and some copies in header strings cannot be wiped: L-4); an operator who is the attacker; a provider that is itself compromised.

## Invariants, and how each is held

The review checked each of SPEC §1's eight invariants against the code and by running it.

| # | Invariant | In practice | Evidence |
|---|---|---|---|
| 1 | The master key is never in the data directory | `kman serve` refuses to start otherwise, symlinks included; `init` refuses a data directory holding the key. A backup or copied volume carries ciphertext only. | End-to-end tests for the direct, symlinked and environment-supplied cases; modes checked by hand under umask 022. |
| 2 | Every change goes through the admin service, in one transaction, audited with its actor | The audit row commits inside the command's transaction, so a crash cannot leave an unaudited change. Exceptions are bookkeeping only (L-5, L-6). | Every command is tested for an audit entry with its actor. |
| 3 | A credential is never shown to an app, an operator, a log, an event or a metric; virtual-key secrets and admin tokens are shown once | A planted-secrets session searched every output, response, file and log for each secret and its fragments, and found nothing outside the places they belong. The one deliberate exception is a credential's last four characters (L-1). Later builds add a planted `User-Agent` to the session, with a key, an address and a sentinel in it, which an event keeps only as a client (below). | `e2e/secrets_test.go`; the caveats are M-1 and L-1. |
| 4 | A capped or allowlisted key never forwards an unmetered request | Probes with duplicate and re-cased `model`, escaped keys, non-string models, compressed and non-JSON bodies, and bodiless GETs were each refused as `unmetered_request` or read to the same model the upstream will read. | Regression tests in the gateway, the meter and end to end. Residual risk: M-2, M-3. |
| 5 | The request path takes no locks and reads an immutable snapshot | True of the registry's lookup. The limiter, the meter's day rollover and some pools take small locks or atomics (L-6). | Lookup tests for no locks, no allocations and whole snapshots only. |
| 6 | kman makes no network call the operator did not configure or ask for | A recorded session of a bare install sent **0 packets**; alerts reach the network only through a channel the operator added; with one OpenAI upstream and one request it sent 4 DNS packets for the upstream's name and nothing else. | `scripts/record-network.sh` (Linux; run before each release). |
| 7 | Price data changes only with a release or an audited override | The table is embedded in the binary; overrides are admin commands with audit entries. The release-side risk is M-7. | Tests that pricing cannot reach the network. |
| 8 | No listener is public by default; plain HTTP on a non-loopback admin address is refused | Both listeners bind `127.0.0.1`; an admin Unix socket is `0600`. The proxy listener, though, can be bound off loopback in plain HTTP with no warning (L-3). | Listener tests. |

## Threats, one by one

### A virtual key leaks

**What kman does.** The key can only do what its policy allows: its cap (reserved before the request, so it overshoots by at most one request), its models, its paths, its rate limit, and until its expiry, at most the maximum lifetime (365 days by default) from creation. You stop it with `kman key disable` or `kman key revoke`, and a disabled, revoked or expired key was refused at its next request by every route the review tried: every token form (`Authorization` as Bearer, token, bare or Basic, `x-api-key`, any header carrying the prefix) goes through one authentication that checks status after the secret. The registry swaps whole snapshots atomically, and an older generation never replaces a newer one. The real credential is not in the key, so a leak never exposes it.

**What is left.**

- **No detection.** Nothing in v0.1.0 notices a leak; you find out from the spend ([what to do meanwhile](docs/v0.1.0-scope.md)). A build after it adds canary keys, the one tripwire that needs no baseline: a key with no credential that raises a critical alert at once when anyone uses it ([ADR 0013](docs/adr/0013-a-canary-is-a-key-with-no-credential-and-a-row-of-its-own.md)). It answers `invalid_key` like any bad key and nothing in it or in its planting snippet says what it is, and it is only as good as where it is planted. Its ignore list is the operator's own scanners and is bounded so that it cannot silence the canary. An alert names the address the key was used from, which is personal data in a channel the operator chose. A canary's use also opens an incident the operator can acknowledge and resolve ([ADR 0014](docs/adr/0014-an-incident-is-one-case-per-key-and-an-operator-answers-it-with-commands.md)); the incident's evidence holds the address, and the admin API withholds it unless `expose_client_addresses` is on. A **known source** is the operator's statement that a place is legitimate and is bounded (no wider than an IPv4 /16 or IPv6 /32, never `none` or `unknown` as a client, at most 200 per scope) so that one cannot silence a rule for everyone; it never applies to a canary. Anyone with an admin token can add one, and doing so is audited and alerted (medium).
- **In-flight requests are not cut (M-4).** A long stream outlives a revoke; only the *next* request is refused. Realtime sessions are not in this release.
- **The overshoot is bounded, not zero (M-2).** The reservation's input estimate is bytes ÷ 4. Densely tokenizing text (rare scripts, emoji, code) can cost up to about three times that, so a key can overshoot by up to roughly three times the input side of what is in flight; output is exact. This is a small multiple of the cap, not unbounded.
- **A generic upstream is unmetered by design,** and a capped key on one is refused rather than let through.
- **Price overrides weaken the reservation (M-3).** An override replaces the whole built-in entry, losing its tiers, long-context bands and per-call tool fees, so a request for a priority tier or a very long prompt can be reserved and charged at the base rate. The audit shows who set it.

### A client without a key, or a stolen key used to exhaust kman

**What kman does.** A key's checksum is verified before any lookup, secrets are compared in constant time, and unknown, wrong-secret, canary and credential-less keys all answer the same `invalid_key`. Only a request that carries no `kmn_` key at all gets a different message under that code (nothing was sent, or something that is not a kman key), which depends on what it sent and nothing kman holds. An address that presents more than 30 invalid keys a minute is refused (a /64 counts as one address for IPv6), so guessing is slow, in bounded memory. Request bodies are limited: 32 MiB each; a body that stops arriving for 30 s, or takes over 5 minutes, ends its connection; 512 MiB held across all requests, past which requests get `rate_limited`; idle connections close after 2 minutes; a request head is limited to 64 KiB.

**S-1 (high, fixed in this release).** Before the fix, 20 connections each sending 31 MiB of a stated 32 MiB body and stopping took kman from 19 MB to 898 MB resident and held it, with one valid key, and a client with **no** key could hold a connection indefinitely by promising a body it never sent. The limits above are the fix, with tests.

**What is left.** The limits are constants, with no `kman.yaml` setting. The invalid-key throttle also refuses *good* keys from a throttled address for up to a minute, which is what stops fast guessing and also what lets an abuser lock a shared address (behind a reverse proxy, set `trusted_proxies` so addresses are real).

### A buggy or hostile app

**What kman does.** Strips the app's inbound auth (`Authorization`, `Api-Key`, `X-Api-Key`, `X-Goog-Api-Key`, and any header whose value starts with a key), hop-by-hop headers, and forwarding headers (`Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-Ip`), and never forwards the app's `Host`. The upstream's address comes only from the upstream's row, so an app cannot choose where its request goes. Paths are matched after refusing `.`, `..`, empty and encoded-slash segments. An upstream redirect is never followed: one within the upstream is rewritten to a path, anything else is a 502 with its target withheld, so the app never carries its key off kman. A mid-stream failure cuts the app's connection, so half an answer cannot read as whole. An app's `include_usage: false` is overridden, and requests to OpenAI and Anthropic upstreams go out with `Accept-Encoding: identity`, so an app cannot opt out of metering.

**What is left.**

- **M-1: an upstream's error can show a masked credential to an app.** Providers answer a rejected key with text such as "Incorrect API key provided: sk-proj-…abcd". If a credential is revoked or wrong, the app reads those characters. kman does not read response bodies, and the masking is the provider's. A generic upstream that echoes request headers would show the whole credential: that is the operator's choice of upstream.
- A key and a body are not scanned for secrets: kman forwards what an app sends.

### Real credentials, the master key, the data directory

**What kman does.** Credentials are encrypted under a data key, itself wrapped by the master key; the master key stays out of the data directory (invariant 1), and unlocking hardens the process (no core dumps; on Linux, non-dumpable) and wipes the key after use. `kman rekey` replaces both keys in one transaction, refuses to run beside a server, and deletes the old data key, with `secure_delete` on so old sealed bytes do not linger in free pages. Credentials are never shown after entry, and `last4` aside, appear nowhere (invariant 3). The planted-secrets session found nothing.

**What is left.**

- **A copy made before a rekey opens with the old master key** (the `kman.db.pre-<NNNN>` copies, a backup of the data directory, a snapshot), and a rekey can overwrite that key. After a master-key leak, destroy old copies too and rotate the credentials at their providers ([Upgrade, rekey and old copies](docs/operator-guide/upgrade.md#replace-the-master-key)).
- **L-4:** the master key file's mode is not checked, so a `0644` key file starts silently (Docker secrets are `0444`, so a warning needs care). With `KMAN_MASTER_KEY` the key sits in the process's environment (kman warns). Credential copies in header strings for forwarding live in Go strings that cannot be wiped, so "wipeable" covers the vault's cache, not every copy.
- **L-1: `last4`.** A credential's last four characters are kept (for secrets of 16 bytes or more) so you can tell which provider key to revoke; providers show the same four. Invariant 3 read literally says "never shown", so the SPEC is to be amended to say so; this is the maintainer's call and, if refused, `last4` comes out before v0.1.0.
- **A Unix socket is removed on startup (L-2):** `kman serve` removes any file at the admin socket path, which could be another live kman's socket.
- **Windows and macOS.** The review ran on Linux. File modes (`0600`, `0700`) are Unix concepts; on Windows kman relies on the profile directory's access, and no hardening is applied. Treat the key sources there as unreviewed.

### The admin API

**What kman does.** Bearer tokens only (`Authorization: Bearer kma_…`, never a cookie); the token is looked up by its hash on every request, so a revoked token is refused at once; `Cache-Control: no-store`; bodies are capped at 1 MiB and unknown fields are refused; no CORS, and every route needs a non-simple header, so a web page cannot call it blind. The listener is `127.0.0.1`, or a `0600` Unix socket; plain HTTP off loopback is refused unless TLS or `allow_plain_http` says otherwise. Every change is audited with the token's name. `/metrics` on the admin listener needs an admin token too; the opt-in `metrics_listen` serves it with no authentication, so keep it on loopback or a private network.

**What is left.** The owner admin token is kept in `credentials.json` (`0600`) by design, so anyone who can read that file as you is the owner. `kman login` warns on plain HTTP to a remote host and proceeds (L-7). Keep the admin listener off the network ([TLS and reverse proxies](docs/operator-guide/tls.md)).

### Alert channels

**What kman does.** An alert is the one thing kman sends on its own, and only to a channel the operator added (invariant 6, [ADR 0008](docs/adr/0008-no-network-call-unless-configured.md)): with none, a test fails if alerts touch the network at all. A channel's address is sealed like a credential, since a Slack address is itself a secret: it is read from a prompt, a pipe or an environment variable and never an argument, it is shown nowhere after entry except its host, and the errors kman records or prints never quote it. The address must be `https` (plain `http` only to loopback), holds no login, and kman follows no redirect, so an alert does not end up somewhere the operator did not name. An alert is built from names, ids, counts and addresses and has no field for a secret or for request content; the audit entry's before and after are not copied into it. A webhook is signed with HMAC-SHA256 over its timestamp and body, under a secret shown once. Each channel has its own delivery worker and a 10 second timeout, so a channel that hangs delays no other. The audit log's alert is queued in the transaction of the change, so a committed change is never without its alert.

**What is left.**

- **Alerts are at least once.** A receiver may see a delivery twice and must drop a repeated `X-Kman-Delivery`.
- **An alert is not authentication.** Slack and the receiver of an unsigned address take what arrives: only a webhook is signed, and a receiver has to check the signature and the timestamp.
- **A key's name and id travel to the channel.** They are labels, not secrets, but a Slack workspace will hold them. The outbox holds delivered alerts, with the same content, for the retention period (30 days).
- **A failing alert pipeline is silent to the app** and visible only in `kman channel list` and the log. Watch for a channel with alerts pending.
- **A request kman never saw cannot alert.** Alerts follow the audit log and the priority lane; the detection rules are not in this release. Spend, expiry and refused-credential warnings are alerts too, with the same content rules, and a warning can come up to a minute after the spend that raised it.

### The supply chain

**What kman does.** One workflow builds every release from a pushed tag, with a pinned toolchain, `-trimpath`, and commit timestamps, so releases are reproducible and a post-release job rebuilds them and compares checksums. `checksums.txt` is signed keylessly (cosign) against the exact tag identity, archives and the image carry build provenance (SLSA Build L2) and SBOMs, and the GitHub release is immutable. `install.sh` always checks the SHA-256, verifies the signature with `cosign` or `gh` against that identity (a failed check is final), uses HTTPS only, redirects included, validates the tag before using it, and works in a `0700` temp directory. Workflows pin every action by SHA (a gate enforces it), start every job with `harden-runner`, keep top-level permissions read-only, pass untrusted values through `env`, and use no `pull_request_target`. [How to verify](docs/verify.md).

**What is left.**

- **M-5: `install.sh` installs with no verifier after a warning** when neither `cosign` nor `gh` is installed. The warning is loud and `KMAN_REQUIRE_SIGNATURE=1` refuses instead, but the default trusts a checksum that comes from the same place as the archive. Consider making `1` the default before v1.0.
- **L-8:** `install.sh` is not wrapped in a function, so a truncated `curl | sh` could run part of it. Every line is quoted so a cut leaves a parse error and no action, but it is cheap to fix.
- **M-6: one release job holds every write scope** (`contents`, `attestations`, `id-token`, `packages`) and also runs `govulncheck` built from `tools/go.mod`, so a compromised tool dependency would run with signing rights. `harden-runner` is in audit mode, not block.
- **M-7: the price data.** The weekly job fetches three third-party datasets from their `main` branches into a table that governs cap enforcement. A person reviews the pull request and the generator keeps the most conservative of the three sources, but a poisoned dataset lowering a price is a quiet way to weaken every cap, and the token that opens the pull request is broad.
- A binary from `go install` is unsigned and unstamped.

### What an event records about the caller

**What kman does.** An event holds no header, with one exception ([ADR 0012](docs/adr/0012-an-event-records-the-calling-client-reduced.md)): the request's `User-Agent`, reduced to a **client**, which is a product name and a major version, such as `openai-python/3` or `curl/8`, in at most 32 bytes (`none` when there is no header, `unknown` when it holds no product). An app controls its `User-Agent`, and apps put things in it that they should not: a key, a token, a host name, an email address, a user's name. So the reduction keeps only a word of letters, digits, `_` and `-` that starts with a letter, and up to four digits after a `/`, and cuts everything else; it is a pure function that reads at most 256 bytes, is fuzzed to hold that shape whatever it is given, and never keeps a word that holds `kmn_`, that is followed by `@`, `:` or `.` (an email, a host name, an address, a URL), that is twenty characters or more with a digit in it (a token), that has more than one run of digits or more than three digits (a host label such as `ip-10-0-3-7`, or a short token), or that fills all 256 bytes it reads, so that what follows it cannot be seen. The raw header is not stored, logged, put in a metric or sent in an alert. The client is shown always, unlike a client address ([ADR 0010](docs/adr/0010-client-addresses-are-opt-in-on-the-admin-api.md)): it names a program and not a person. It is recorded for a request that proved no key too, so probing can be told by its client, at the cost of reducing a few hundred bytes of an unauthenticated request's header.

**What is left.**

- **A client is a claim, not proof.** It is as easy to change as the header; a holder of a leaked key can send the `User-Agent` of the key's own app. It is a signal for an operator and for the location rules, and no part of authentication.
- **A first word that looks like a product but is not one survives.** An app that sends only its user's first name, or a project's code name, as its whole `User-Agent` has that word kept, in lower case and cut to 32 bytes. What follows a first word that is an address, an email, a dotted host name or a URL is never kept, and neither is a `kmn_` key, a name of twenty characters or more holding a digit, or a name with more than one run of digits or more than three digits, which an EC2 default host name (`ip-10-0-0-1`), a numbered host (`node-0042`) and a short token (`a1b2c3`) all have. A dotless host label in words with one short number (`build-server-03`, `web01`) or a short token of letters can survive, bounded to one word of 32 bytes: it cannot be told from a product (`urllib3`, `aws-sdk-go-v2`).
- **A product named with numbers reads as `unknown`.** The rule that refuses host labels refuses a real product with two runs of digits or more than three digits too (`x86_64-linux-gnu`, a name with a year in it). `unknown` cannot be a known source, since it would silence every request that does not say what it is, so an operator whose app is one of these takes one `new_client` alert after learning, or turns the rule off for the key. Once `unknown` is in a key's places, any other `User-Agent` that reads as `unknown` is no new client for that key: a client is a claim and not proof, so the rule is a signal and this weakens it only for such keys.
- **The `User-Agent` is still forwarded to the upstream as the app sent it,** as before: kman's header stripping removes a key at the start of a header's value (see above), not one inside a longer one. That is the app's own header going to the provider it chose, and not something kman records.
- **A request with no key costs a little more.** Its client is reduced, in about 60 nanoseconds for a real `User-Agent` (`BenchmarkClientOf`; `BenchmarkBadKey` builds its gateway without an event bus, so it does not reach the reduction); the made-up key itself still costs nothing further (`BenchmarkBadKey`).

### A key id without its secret

A key id is in every token, in events, alerts, metrics labels and commands, and is not a secret. Since #220 a refused request that names one is recorded against that key, so that a rotated-out secret used again is seen as the key's. What someone who holds only an id must not be able to do, and how it is stopped:

| Attempt | What kman does | Test |
|---|---|---|
| Learn from the answer whether the id exists, or whether a secret was rotated out | The same `invalid_key`, headers included; only the event differs | `TestARefusedSecretIsAttributedToItsKeyAndAnsweredLikeAnyBadKey` |
| Raise `new_country` and the other location rules, to bury a real alert | The places of these requests are rows of their own and are never new | `TestARequestWithoutTheSecretNeitherRaisesALocationRuleNorTeachesAPlace` |
| Visit from a place first, so that a later theft from it is quiet | A place seen without the secret is still new when the secret is used from it, and is never usual | the same test |
| Fill the 1,000 places a key keeps, past which none is new | They are counted apart | `TestPlacesWithoutTheSecretDoNotUseUpTheKeysPlaces` |
| Push the key's real callers off its callers table, or its places off its places list | Their events are refusals with the code `invalid_key`, which the callers and clients leave out; their places are listed after the key's own | `TestRefusalsWithoutTheSecretAreNotTheKeysCallers`, `TestPlacesWithoutTheSecretAreListedAfterThoseTheKeyWasUsedFrom` |
| Fire a canary | A wrong secret for a canary is recorded against no key | `TestAWrongSecretForACanaryIsNobodysEvent` |
| Be offered as a known source | They raise no detection, and a `retired_secret` detection offers none | `TestWhatAUseWithoutTheSecretShows` |

**What is left.** Someone who knows an id can add refused entries to that key's events, with any program name they like, from any address they have, and to its places, where they come after the places the key was used from and say how many came without the secret. They are in no key's **callers** or **clients**: those are read from requests that had the secret (`caller_buckets` never counts them, and the reads of events leave out refusals with the code `invalid_key`), so a thousand program names cannot push a real caller off the first page (`TestRefusalsWithoutTheSecretAreNotTheKeysCallers`). They do add to the key's refused count per hour (`usage_hourly.blocked`), which is one row an hour however many there are, and to its feed. The limit on invalid keys from one address (30 a minute) bounds the rate. The request does not change **last seen**. A known id's refusal is looked up in the GeoIP database and compared with the retired hashes, which an unknown id's is not: a difference of microseconds that a network's jitter hides, and which a wrong secret for a real id already had in part.

### What the location rules reveal and miss

**What kman does.** After a key's learning period (7 days from its first forwarded request, by default), the first use from a country, ASN, network or client the key has never been used from raises a detection on its incident and an alert ([ADR 0015](docs/adr/0015-the-location-rules-run-in-the-transaction-that-records-a-new-place.md)). A refused request counts. The detection runs in the event writer's transaction, off the request path.

**What is left.**

- **A thief inside the baseline is invisible.** A place the key had during its learning period is normal to these rules, so a key that leaked in its first week, or that is used from the thief's network while it is still being learned, raises nothing. A canary is what catches that; a baseline is only as good as its first week.
- **A thief who copies the owner's country, network and client is invisible too.** A client is the caller's own claim, a country and ASN are only as precise as the GeoIP database, and a network is a /24 or /64. The rules make the easy case loud, a key turning up somewhere new, and nothing more.
- **A key that was only ever refused is not watched.** No learning period starts until a forwarded request, so nothing is raised for a key whose every request was refused (the refusals are in `kman events` and `kman key places`).
- **The first place of a kind is raised once learning is over,** so that a thief abroad is loud on a key used only on a private network. The price is one incident per key when a GeoIP database is added later (or clients start being recorded), which an operator may learn to dismiss; `this-was-me` resolves it, and installing GeoIP before creating keys avoids it.
- **A key used from more than 1,000 places of a kind stops raising for that kind.** The overflow row is not a place.
- **A known source silences what it names, and a CIDR silences a whole request.** A country, ASN or client the operator added hides only a new place of its own kind, so a thief from a known country is still raised for a new ASN or client, but a thief who matches it in one way and is new in no other raises nothing. A known CIDR hides everything from inside it. The bounds that keep an operator from silencing everything are in [ADR 0014](docs/adr/0014-an-incident-is-one-case-per-key-and-an-operator-answers-it-with-commands.md).
- **A flood is partly counted, not raised.** Past 100 requests of one key in a writer batch, only a rule not yet raised in that batch is raised; the places are all recorded, and a log line says so. This keeps a thief spraying new addresses from stalling event recording.
- **Networks are personal data.** The alert names the address, the network and, for a new network, the networks the key normally uses, because it goes to the operator's own channel. The admin API, the CLI and the incident timeline withhold all three unless `expose_client_addresses` is on (ADR 0010). Text from a database file or a header in the alert is cleaned of control characters and bounded.

## Dashboard

The sign-in and session shell (#155), and the page script, the live stream and the design system the pages are built from (#156), are built; so are the tests marked for those two tickets. Needs attention and the incident pages (#157) are built, with their actions, so are the key list, the key pages and creating a key (#158), the welcome of a fresh install, the upstream pages, connecting a provider and credential compromise from an upstream (#159), the live feed, the audit log and the price notes (#160), which only read, canaries and known sources under Keys (#161), and editing a key’s policy (#162), a form whose save is held to the revision it was reviewed at, and `kman demo` and the dashboard’s docs (#163). The dashboard ships with M3 (`v0.3.0`). Its security review, [the one of v0.3.0](docs/security-review-v0.3.0.md) (#165), tried each threat below with probes, two real browsers and a scanner, and found no way for someone who is not the operator to act as one or to read a secret; it changed three things, marked below. This section is the design its build tickets implement, with the reasons in [ADR 0016](docs/adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md). Each test’s ticket identifies the build step that adds or extends it. The tests that drive a browser run in their own CI job.

The dashboard adds two actors to the table above: **a web page the operator visits**, which can make their browser send requests, and **a server on another port of the operator's machine**, which their browser may talk to. What the attacker is after is the operator's session, because a session can do most of what an operator can.

### Script injection from data an attacker chooses

**Wants.** To run script, or make requests, as the operator, from the page that shows their leaked key being used.

**How.** By putting markup in a field the dashboard shows. Whoever holds a leaked key picks the `User-Agent` of their requests. Anyone who can reach the proxy, with no key at all, picks the request's method and the path an event keeps (up to 256 bytes of any characters). Others are the model name, a key's name, note and tags, a canary's planted location, an upstream's name, an AS organisation from the GeoIP database, a known source's label, and the incident evidence and audit entries built from these. htmx widens it: injected `hx-post` and `hx-trigger` attributes make requests with the session even where no script can run.

**What kman does.**

- Templates (templ) escape every value for where it lands. Nothing bypasses that: no `templ.Raw`, no `templ.SafeURL` of a value that is not a constant. A value kman did not mint or validate never goes into a URL, an `hx-` attribute, a style or a script.
- Control and bidirectional-override characters, and the other characters that do not show (zero-width ones, line separators, broken bytes), are written as their numbers, and each such string is isolated (`<bdi>`), so it cannot reorder the text around it. That element also carries `hx-disable`, so htmx ignores attributes inside it. A command that holds such a character is shown with the number and offers no copy button, since a pasted line break would run a command; a command's words are quoted for a shell.
- A live update carries HTML the same templates made, inside the stream, and the page asks for nothing because one arrived.
- The audit log's filters are part of its address, and only a value made of letters, digits, `.`, `_` and `-` goes into one. The command shown for a model without a price is not offered for a name that is not a plain id, or that a shell command would read as a flag.
- The policy allows scripts and styles only from kman's own files, with no inline and no `eval`, and htmx is set to run nothing from swapped content.
- An upstream is linked by its name only where the name can be part of an address, and otherwise by its id.
- Earlier layers narrow two fields: an event keeps only a reduced **client** ([ADR 0012](docs/adr/0012-an-event-records-the-calling-client-reduced.md)) and only a model name that is a plain id. The templates do not rely on it.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestClientOfDropsWhateverAnAppPutInItsUserAgentThatItShouldNotHave`, `FuzzClientOf` | A client holds only a product name and a number | passes today |
| `TestDashboardHostileDataRunsNoScript` | Every field above, seeded straight into the store with payloads: no script ran, no violation fired, no request the test did not make, the text shows literally, the layout holds. So far on Needs attention, the incident pages, the key list and pages (a canary's among them), creating a key, editing a key’s policy (its form, review and conflict), the canary and known-source pages, their confirmations, the show-once secrets, every column of the live feed and the audit log (as loaded and as it arrives), the price notes, and the upstream list and pages (where they forward to, their path rules, header and SDK variable among them), credential compromise there, and connecting a provider and the wait for its first request | #157, extended by #158 to #162 |
| `TestHostileFieldsAreShownSomewhere` | Every seeded field is shown by a page of that test, or is listed as waiting for its page | #157, extended by #158 to #162 |
| `webdriver_hostile.py`, `seed_hostile.sh` (`scripts/review-v0.3.0`) | The same through the real binary, with hostile text put where an operator or a stranger can put it (a key’s note, a canary’s place, known-source labels, the method and path of requests, which an incident also keeps): every page opened in Chrome 159 and Firefox 161 ran no script, made no markup and no request to a listener the payloads named, and the text showed as written | v0.3.0 review |
| `TestDashboardLint` | No `templ.Raw`, non-constant `SafeURL`, inline script or style, `hx-on`, `unsafe-*` or polling; no request or event stream made by script except the stream and the two checks of `static/live.js`, to constant addresses | #155, #156 |
| `TestTextSomeoneElseChoseIsShownAsItIs`, `FuzzUntrustedText`, `TestACommandIsQuotedForAShell` | Text someone else chose becomes no markup and no unseen character, and a command made of it is quoted, or not offered to copy | #156 |
| `TestALiveUpdateKeepsFocusScrollAndTyping` | A live update leaves the focus, the scroll position, the row under the pointer and a form being typed in alone, and the page fetches nothing for it | #156 |
| `TestDashboardSecurityHeaders` | The policy (workers refused) and the other headers are on every response, refusals included, and the htmx settings are on every page | #155 |

**What is left.** An attacker's text is still shown, and text can lie: a path or a key note that reads as an instruction, or a look-alike letter. Treat what a thief could have typed as theirs. The policy is a second layer for script only. Against injected htmx attributes the defence is escaping: `hx-disable` holds only for markup that stays inside its element, and injected markup that closes it gets out. A browser extension can read and change the page. The admin commands check what an operator or a stranger can type, which is why the review could put only short text without controls in a note, a place or a label: the harness writes past those checks, and the templates do not rely on them. OWASP ZAP’s active scan of 97 addresses of a signed-in dashboard found no injection of any kind.

### A login link leaks

**Wants.** To use the link `kman dashboard`, or plain `kman` at a terminal, made, before the operator does.

**How.** From shell history, terminal scrollback, a chat paste, a link-preview bot that fetches it, the `Referer` header, browser history, a reverse proxy's access log, or another user's view of the process list.

**What kman does.**

- A link works **once** and for **60 seconds**, holds 256 random bits, is kept only as a hash in memory, and dies with a restart or with the rotation of the admin token that made it.
- **Fetching it uses nothing.** The page has a "Sign in" button that POSTs, and nothing submits by itself.
- The command to type carries no secret. The link is **printed only when no browser is opened** (and under WSL, or with `--print-link`), alone when the admin listener is on this machine's loopback, and is never a program's argument: the browser is opened on a `0600` file that forwards to it, kept in a directory of its own under the config directory. kman then says how to get a printed link if no dashboard appeared.
- Plain `kman` makes a link **only when its input and output are a terminal**, so one that is piped or redirected, as by a cron job, writes none to a log. `--no-open` makes none.
- `Referrer-Policy: same-origin` sends it to no other origin, the sign-in page loads only kman's own files, and kman logs neither the link nor the `Referer`.
- By the time it is in browser history, it is used.
- Minting and signing in are audited, and the "used or expired" page tells an operator who did not use it what to do.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestLoginLinkSignsInOnce` | A second POST, and the loser of two at once, are refused | #155 |
| `TestLoginLinkExpiresAfter60Seconds` | An old link, a link from before a restart, and one whose admin token was rotated do not work | #155 |
| `TestGetOfALoginLinkDoesNotUseIt` | Any number of GETs leave it usable; the page submits nothing by itself | #155 |
| `TestDashboardCommandPutsNoLinkInProcessArguments` | What it starts is given the file's path, the file is `0600`, and no link is printed when a browser opens | #155 |
| `TestDashboardLogsNoLoginLinkOrToken` | The server log holds no link, no pasted admin token, no cookie value and no page key | #155, extended by #156 |
| `FuzzLoginToken` | The parser accepts exactly its format | #155 |
| `TestPlainKmanMakesNoSignInLink` | Plain `kman` that is not at a terminal, or run with `--no-open`, makes no link | ADR 0019 |

**What is left.** Whoever gets an unused link within 60 seconds **and can reach the dashboard** signs in. The operator sees a used link, and `kman audit` shows a `dashboard.sign_in`; both alerts are low severity, so a channel hears of them only with `min_severity` low. Rotate the admin token that made it. A link on a published `dashboard.url` can be reached from anywhere, and its proxy logs it. A browser packaged so that it cannot read the config directory needs the printed link, which then sits in scrollback. Where kman prints links, plain `kman` leaves one there each time it is run to see the status, used or not. A terminal that is recorded or shared counts as one. If the system opens `.html` files in an editor, the editor shows the link.

### A hostile web page in the same browser

**Wants.** To act on the dashboard with the operator's session, or to read it.

**How.** A cross-site request or form; the same from a page on another `localhost` port, which counts as the same site, so `SameSite` cookies go with it (Grafana, CVE-2022-21703); DNS rebinding, which makes the attacker's own name resolve to loopback; framing the dashboard under a decoy to catch clicks; signing the operator in as someone else; sending the browser to a path crafted so that the command the dashboard then tells the operator to run does something else.

**What kman does.**

- Only a POST changes anything. `http.CrossOriginProtection` refuses a POST that a browser marks `same-site` or `cross-site`, which covers another port, and the sign-in forms are behind it too.
- Any other request from another site or port is refused unless it is a top-level navigation.
- The `Host` header must be the dashboard's own, so a rebound name is refused before anything else happens.
- `frame-ancestors 'none'` and `X-Frame-Options: DENY`; `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy` `same-origin`, `Cross-Origin-Embedder-Policy: require-corp`; no CORS header.
- For one second after a page appears or regains focus, a control that changes something does nothing, so that the second click or key press of a pair begun elsewhere cannot land on it. Nothing else is asked of the input, so a keyboard, touch and assistive technology are not shut out.
- A path to return to after sign-in (`next`) is accepted, followed and printed in a command only if it is made of letters, digits, `.`, `_`, `-` and `/` under `/ui/`, with no `.` or `..` segment.
- The cookie is `HttpOnly` and `SameSite=Strict`, and the admin API and `/metrics` never accept it.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestDashboardRouteTable` | Every route, a section's included, needs a session except the sign-in pages, the static files and the aliveness route, carries the headers, changes only by POST, and sits behind the checks | #155, #156 |
| `TestDashboardRefusesCrossOriginRequests` | Cross-site, same-site from another port, a foreign `Origin` with no `Sec-Fetch-Site`, and a subresource GET are refused | #155 |
| `TestDashboardRefusesAForeignHost` | A rebound name gets 421; another loopback name gets the fixed page and no cookie | #155 |
| `TestCrossSiteDeepLinkKeepsTheSession` | A link from another site reaches the signed-in page, and does nothing else | #155 |
| `TestAChangeWaitsForThePageToSettle` | Within a second of the page appearing or regaining focus nothing changes; after it, Enter, Space, a script's click and a touch tap work | #156 |
| `TestSignInReturnsOnlyToADashboardPath` | `next` cannot send a browser off `/ui/`, and neither the page nor `kman dashboard --next` shows or accepts one holding a shell character | #155, #156 |
| `TestADashboardCookieIsNeverAccepted` | The admin API ignores cookies: today one named `kman_session` holding an admin token. #155 repeats it with a live session's cookie | passes with both an injected admin token and a live dashboard session cookie |
| `TestMetricsRefusesTheDashboardCookie` | So does `/metrics` | #155 |
| `TestDashboardBrowserHostilePagesChangeAndReadNothing` | In a signed-in Chromium, pages on another port under `kman.localhost`, `localhost` and `127.0.0.1` post a form that ends the session or makes a known source, try eight kinds of request a script can make with the cookie (`fetch`, `EventSource`, `<script>`, `<link>`, `<img>`, a header that needs a preflight), and frame the dashboard; a name that resolves to loopback asks for it. Every answer is a refusal, nothing changes and nothing is framed. With the cross-origin checks removed the same-site form ends the session: the cookie does go with it, and the checks are what stop it | v0.3.0 review |
| `TestARefusedRequestToASignInPageClearsNothing` | A request another site made, and the server refused, does not make the browser clear what it holds for the dashboard | v0.3.0 review |

**What is left.** A browser too old to send `Sec-Fetch-Site` is judged by `Origin` against `Host`, port included, and a client that sends neither header is let through: that is the CLI’s and a scanner’s, which hold the cookie anyway. The pages carry no token for a form, as ADR 0016 decided, which scanners report as the absence of an anti-CSRF token. Before the review a refused request to a sign-in page still carried `Clear-Site-Data`; the review could not make Chrome 159 or Firefox 161 clear the dashboard’s storage with it from another site (an `<img>`, a `no-cors` `fetch`), but a refusal has no use for it, so only a request that passed the checks sends it now. `SameSite` is not the defence here: every browser treats the ports of one host as one site, and Safari 27.2 (on macOS 26, under WebDriver) sent the cookie on a navigation from a `localhost` page to `kman.localhost`. A page can still make the browser navigate to a dashboard page, signed in. The attacker cannot read it, but can try to time the operator's clicks onto it: the wait above stops a double-click at ordinary speeds, not one set slower than a second, nor an operator talked into clicking later where a button will be. Revoking and credential compromise also need a name typed.

### Cookies are not isolated by port

**Wants.** The session cookie, by being a server the operator's browser talks to.

**How.** A cookie goes to every port of its host ([RFC 6265 §8.5](https://www.rfc-editor.org/rfc/rfc6265#section-8.5)). A cookie set on `localhost` reaches every development server, preview and tool the operator opens on `localhost`.

**What kman does.** The dashboard has **its own host name, `kman.localhost`**: a browser does not send its cookie to `localhost`, `127.0.0.1` or another `.localhost` name. A session also ends after 12 hours idle, 7 days, sign-out, or kman stopping. A short idle timeout alone was rejected: a thief who uses a cookie at once keeps it alive.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestDashboardServesOnlyItsOwnOrigin` | Links and cookies use the one origin; `localhost` and `127.0.0.1` set no cookie | #155 |
| `TestSessionCookieAttributes` | Name, attributes, no `Domain` or lifetime, on `http` and on `https` | #155 |
| `TestACookieAddedBesideTheSessionDoesNothing` | A second cookie of the name signs nobody in or out | #155 |
| `FuzzSessionCookie` | The parser accepts exactly the canonical 43-character representation. The duplicate-cookie test verifies the eight-cookie limit. | #155 |
| [Browser checks](docs/adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md#what-the-browsers-do) | Which names get the cookie, in Chrome, Edge, Firefox and Safari | recorded 2026-11-30; rerun 2026-12-01 (#165) in Chrome 159 and Firefox 161, where nothing changed. Safari was not rerun |

**What is left.** **A server that means to steal it still can.** Someone who can listen on any port of the machine, another user included, and can get the operator's browser to `kman.localhost:<their port>` (a link or a redirect from any page is enough) receives the cookie, and with it the session. No browser kman supports ties a cookie to a port. Over plain HTTP the cookie has no `Secure` or `__Host-` (Safari drops both), so such a server can also overwrite it, which signs the operator out. On a machine shared with people you do not trust, serve the dashboard over HTTPS on a name of its own **that is not a loopback name**: a `Secure` cookie then goes only to a server holding a certificate for that name. HTTPS on `kman.localhost`, `localhost` or a loopback address does not do this, since browsers treat plain HTTP there as secure and send the cookie to it. With `dashboard.url` set to `http://localhost:…`, as Safari before macOS 26 needs, the separation from development servers is gone too.

### Secrets in the browser

**Wants.** A new key's secret, an admin token or a credential, from the browser after the operator is done with it.

**How.** Back, the back/forward cache, the HTTP cache, htmx's history cache in `sessionStorage`, a URL, a live event, a form's remembered value.

**What kman does.**

- A show-once secret is only in the response to an htmx POST: never in a GET, a URL, a redirect, a cookie or a live event. A credential, an alert channel's address or an admin token goes one way and is never rendered back, not even after a validation error.
- A user name, a password, a query or a fragment typed into a provider’s base URL is not rendered back either.
- `Cache-Control: no-store` on every response. htmx keeps no history (`historyCacheSize` 0).
- `no-store` does not stop the back/forward cache in Chrome, Edge or Safari, so kman's script removes the secret when its dialog closes and on `pagehide`, clears secret fields, and reloads a restored page, which shows the sign-in page after a sign-out.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestDashboardBackShowsNoSecret` | After closing the dialog, leaving and coming Back, no secret is on the page or in storage | #156, driven for real keys by #157 |
| `TestRotatingShowsTheNewSecretOnceWithTheAppsThatNeedIt`, `TestACompromiseShowsEveryNewSecretOnce` | A new secret is only in the modal of the answer to the POST, a plain form without the page's script changes nothing, and a credential given is neither shown back nor logged | #157 |
| `TestBackAfterSignOutShowsNoData` | A restored page reloads to sign-in | #156 |
| `TestCreatingAKeyIsReviewedThenShownOnceWithTheLinesForTheApp`, `TestDashboardBrowserCreatesAKeyAndWatchesItsFirstRequest` | A key made on the dashboard is only in the modal of the answer to the confirmed form, never in its review, a later page, the address or storage, and a plain form without the page's script makes none | #158 |
| `TestAPresetProviderIsConnectedInThreeStepsEachSavedOnItsOwn`, `TestWhatIsWrongWithACredentialIsSaidNextToItsFieldAndItIsNeverShown`, `TestAPasswordInABaseURLIsNotShownAgain`, `TestACredentialLeakIsAnsweredFromItsUpstream` | A credential typed into a step or a compromise is in no answer, refused or not, and not in the log; a plain form without the page’s script saves none; a first key and rotated ones are only in the modal | #159 |
| `TestDashboardBrowserConnectsAProviderAndSeesItsFirstRequest`, `TestDashboardBrowserAnswersALeakedCredentialFromItsUpstream` | Through the real binary, the credential and each new secret are gone from the page once saved or closed, after Back and a reload too | #159 |
| `TestCreatingACanaryIsReviewedThenShownOnceAsTheLinesToPlant`, `TestACanaryIsPlantedFromTheKeyList` | A canary's key is only in the modal of the answer to the confirmed form, within the lines to plant, which say nothing of what they are; a plain form without the page's script makes none | #161 |
| `TestPlantedSecretsAppearOnlyWhereTheyAreMeantTo` | The planted-secrets session also drives the dashboard (rotation and credential compromise from an incident, creating and rotating a key from the key pages, connecting a provider and credential compromise from the upstream pages, creating, using, arming again and revoking a canary, adding a known source, and the live feed and audit log while keys are used and admin tokens made, so far), then searches page HTML, the browser profile and cache, live events and the server log | extended by #157, #158, #159, #160, #161, #218 |
| `TestAddingAChannelIsReviewedAndItsAddressIsNeverShown`, `TestAWebhooksSigningSecretIsShownOnce` | A channel's address is in no answer, refused or not, a plain form without the page's script adds none, and a webhook's signing secret is only in the modal of the answer that added it | #218 |

**What is left.** The clipboard and its history, browser extensions, a password manager's offer to save what you pasted, the screen, and the browser's memory. A page restored from the back/forward cache is visible for the moment before it reloads (without secrets). `TestDashboardBackShowsNoSecret` runs this on the finished dialog in Chrome; the checks of Edge, Firefox and Safari were run on one script-inserted node.

### Other users on the same machine

**Wants.** To use or imitate the dashboard from a second account on the operator's machine.

**How.** Loopback is shared: any user can connect to the port, listen on one that is free, and read other processes' arguments.

**What kman does.**

- **The login is the defence, not the address.** Without a session, kman serves nothing that holds data: the sign-in pages, static files, the aliveness proof, the page that reloads a link, the page for another loopback name, and the script that unregisters a worker.
- No login link in any process's arguments. The forwarding file is `0600`.
- On a loopback address kman holds **both** `127.0.0.1` and `[::1]`, and does not start if it cannot, so nobody sits on the one a browser tries first. The `ssh` tunnel `kman dashboard --remote` prints fails unless it gets both.
- No lockout on wrong tokens, so another user cannot lock the operator out.
- **Sessions end when kman stops,** so a cookie sent to whatever takes the port while kman is down is worthless afterwards.
- An open page that loses its server sends no cookie and shows nothing new until the server proves, with a key of that page's own, that it is the same run.
- Signing in again is led by the `kman dashboard` command; the form that takes a pasted token is closed until asked for.
- Once back, kman clears the origin's cache and storage at sign-in, serves its own files under a path new to each start, and tells a service worker to unregister, from the server and from its page script.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestDashboardRouteTable` | No route gives data without a session | #155 |
| `TestDashboardBindsBothLoopbackAddresses` | Both are held; serve refuses to start if either is taken | #155 |
| `TestDashboardPrintsATunnelThatNeedsBothAddresses` | The printed command has both forwards and `ExitOnForwardFailure`, and the one without IPv6 is marked as only for such a machine | #155 |
| `TestWrongTokensDoNotLockOutTheRightOne` | A flood of wrong tokens does not stop a sign-in | #155 |
| `TestRestartEndsEverySession` | An old cookie and an unused link are refused by a new run | #155 |
| `TestDashboardBrowserSignIn` | Chrome opens a CLI-minted login link, shows the frame after sign-in, and the server refuses the old cookie after sign-out | #155 |
| `TestDashboardRefusesPlainHTTPOffLoopback` | No sign-in over plain HTTP to a name that is not loopback | #155 |
| `TestPlainHTTPNeverCarriesThePastedAdminToken` | Chrome loads the paste form of an HTTPS dashboard from its plain HTTP backend, and the token typed into it leaves only over HTTPS | #155 |
| `TestStaticFilesHaveANewPathEachStart` | A path from an earlier run is not used again | #155 |
| `TestSignInClearsTheBrowsersCacheAndStorage` | Every sign-in response carries `Clear-Site-Data`, and a page cached by another server is gone after it (`chromedp`) | #155 |
| `TestAServiceWorkerCheckGetsOneThatUnregisters` | On any path of the listener, and a worker another server registered is gone on the next load (`chromedp`) | #155 |
| `TestAPageUnregistersWorkers` | A worker that passes pages through is gone once a page loads | #156 |
| `TestAPageResumesOnlyWithTheSameServer` | Against a restarted or a foreign server, or with another page's key, an open page sends no cookie, swaps nothing and does not reload | #156 |
| `TestTheAliveRouteProvesOnlyThisRun`, `TestTheScriptsHMACMatchesGo` | The proof is the nonce's HMAC-SHA256 under the page's key, which a new run cannot make; the page's own HMAC, used because `crypto.subtle` is missing where a browser does not count the origin as secure, agrees with Go's | #156 |

**What is left.** **While kman is not running, whoever listens on its port is the dashboard** as far as a browser can tell, over plain HTTP: it can show a sign-in page that asks for an admin token, and a pasted token is the operator's whole authority and works when kman is back. **It can also leave something behind.** In the [browser checks](docs/adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md#what-the-browsers-do), a page it cached was still shown in Chrome, Edge and Firefox after the real server returned (Safari, driven by WebDriver, asked again, which may be WebDriver's doing), and a service worker it registered stayed in all four browsers, until `Clear-Site-Data` or, for most workers, an unregistering script removed it. kman's clearing is not complete: a worker registered to hold on can keep answering, the sign-in link included, until the browser next fetches its script, and a cached page at a fixed address is shown until something clears it. A page like that can act as you after you sign in.

So: if `kman serve` fails because its port is taken, or you opened the dashboard while kman was down on a machine others use, **clear the browser's data for the dashboard's origin**, sign in with a link from `kman dashboard`, and rotate any admin token you pasted. HTTPS on the listener stops another process posing as the dashboard, as long as it cannot read the key. The same listener can catch the CLI's token, which is older than the dashboard. With a published container port, a tunnel you made yourself, WSL2, Docker Desktop or a virtual machine's port forwarding, kman cannot hold the browser's loopback addresses: whoever else listens there is the dashboard even while kman runs. Root, and anyone who can read your files, are not defended against.

The sign-in routes need no session, so any user of the machine can try to hold connections to the listener with a request that sends its head and a part of its body, and stops. The admin, dashboard and metrics listeners give a request 30 seconds to arrive, head and body, and close the connection after that (the review found 300 such connections still open after 95 seconds, each costing 2 to 3 KB; [its L-3](docs/security-review-v0.3.0.md#l-3-low-fixed-a-request-body-that-stops-arriving-holds-its-connection-for-ever), fixed). A live stream lifts the deadline for its own connection. Until the 30 seconds pass a connection still costs a goroutine and a descriptor, so a sender who keeps opening them can still use up the listener's descriptors: with the listener on a loopback address that is a user of the machine, and with the admin listener published (a container, TLS on a public address) a stranger.

### A flood of requests, watched from the dashboard

**Wants.** To slow the proxy, or to hide a use of a key, by sending more requests than an open page can take, with or without a key.

**What kman does.** The live feed loses events before it ever waits: each page has a bounded subscription of its own on the event bus ([ADR 0011](docs/adr/0011-the-live-event-feed-drops-for-a-slow-client-and-never-waits.md)), counted apart from the admin API's streams, at most 6 pages a session and 64 in all, and the page says how many it missed. A page keeps 500 rows. The events themselves are stored whatever a page shows.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestWatchedEventStreamsAreCountedApartFromTheAdminAPIs` | Open pages leave the admin API its event streams, and are bounded themselves | #160 |
| `TestAFeedThatFallsBehindSaysHowManyRequestsItMissed` | A page that does not keep up shows what arrived and the count of what did not, which together are everything sent | #160 |
| `TestTenThousandRequestsDoNotSlowTheFeed` | The page stays quick and keeps 500 rows | #160 |

A page that reads nothing holds one of its session’s 6 streams, and no event queue grows for it: the review sent 3,000 requests past one and the process grew by 2.8 MB, and revoking the session’s admin token closed a stream whose client reads nothing in 0.0 s.

**What is left.** A stream whose client has stopped reading is stuck in a write, where the heartbeat’s check of the session cannot run, so it outlives the session’s timeout (not its sign-out, rotation or revocation) until the client reads or the connection drops, holding one of the 64 ([L-4](docs/security-review-v0.3.0.md#l-4-low-open-a-stream-whose-client-stopped-reading-outlives-its-sessions-timeout)). A flood pushes what matters off the 500 rows, and the bus itself can drop events when its own queue is full (counted in `/metrics`, not on the page). Incidents and alerts do not depend on the page. A mark says what resembles an incident, not that it is part of it, and an unmarked request is not thereby yours.

### `kman demo` reaching an install that is not its own

**Wants.** Nothing: this is a mistake, and the cost of it is real. The demo's dashboard shows commands to copy, with ids that are small integers (`kman incident ack 1`) and names an operator may also use. Pasted into the shell of someone who runs kman, one could act on their install.

**How.** By a command copied from the demo to a terminal whose `KMAN_ADMIN_URL` and `KMAN_ADMIN_TOKEN` name a real install (they win over `--config-dir`'s credentials file), or by the demo itself reading a real install's settings.

**Defences.**

- The demo is a second kman: a temporary directory of its own, its own master key, ports chosen by the system, and none of a real install's files read or written. It refuses `--config-dir`, and ignores `KMAN_ADMIN_URL`, `KMAN_ADMIN_TOKEN` and every other `KMAN_` setting, so it runs on a machine that has an install.
- Every command its dashboard shows ends in `--config-dir <the demo's directory>`, and its credentials file is marked as the demo's: a command for it ignores `KMAN_ADMIN_URL` and `KMAN_ADMIN_TOKEN` and says `DEMO` on standard error. A command copied from the demo therefore reaches the demo from any shell, and one that reaches a real install is not the demo's.
- The demo's upstream is a server inside it on a loopback port; its credential is fake and its places are documentation addresses. `scripts/record-network.sh` runs it and counts the packets that leave the machine: none.
- It deletes its directory when it stops, by Ctrl+C, SIGTERM or a closed terminal. A killed demo leaves a `kman-demo-*` directory in the temporary directory, which holds a master key that protects nothing.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestDemoRefusesAnExistingConfigAndTouchesNothing`, `TestDemoRefusesARealConfig` | Pointed at an install, the demo refuses and changes nothing | #163 |
| `TestDemoRunsOnItsOwnAndLeavesNothingBehind`, `TestDemoRunsBesideAnInstallAndNeverTouchesIt` | With a real install running and its `KMAN_` settings in the environment, the demo reaches none of it, and the install's files are as they were | #163 |
| `TestEveryCommandTheDemoShowsNamesTheDemosInstall` | No command a page of the demo shows lacks `--config-dir` | #163 |
| `TestACommandForTheDemosInstallIgnoresTheEnvironmentsAdminSettings` | A command for the demo takes nothing from `KMAN_ADMIN_URL` or `KMAN_ADMIN_TOKEN` | #163 |
| `TestDashboardBrowserDemoLeakIsAnswered` | A browser signs in with the demo's link, answers the decoy's incident, and the stopped demo leaves no directory | #163 |

**What is left.** A demo killed with SIGKILL leaves its directory. A command copied from a demo that has stopped reaches nothing: its directory is gone.

### A page that says one thing and does another

**Wants.** To make the operator’s own click do what they did not read, or to make them believe something kman does not do.

**How.** By acting between the moment a confirmation is drawn and the moment it is confirmed: an incident that sees a new place is a place the operator did not read. By a page that promises a protection kman has not built.

**What kman does.**

- Every action is a confirmation that says what it does, what it spares, whether it can be undone, and the command that does the same. A test runs each beside its command and compares what they leave in the audit log ([A stolen session](#a-stolen-session)).
- A confirmation that adds known sources (**This was me**) carries what it listed, and the change is refused, with nothing done and the incident open, if the incident has seen another place since. Without that the command added every place the incident had seen when it ran: a thief using the key from somewhere new while the operator read it had that place made known, for one key or for every key, by the operator’s click (the review’s S-2).
- A policy edit is held to the revision it was reviewed at, revoking and credential compromise need the name typed, and the server checks it.
- A hint says what kman does and not what it will: **Retired secret** said that any use of one raises an alert before any code did (the review’s L-1). The rule `retired_secret` now does ([a key id without its secret](#a-key-id-without-its-secret)).

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestThisWasMeAddsOnlyWhatItsConfirmationListed` | A place the incident sees after the confirmation is drawn is refused, with no known source added and the incident open; opened again, the confirmation lists it and adds it | v0.3.0 review |

**What is left.** The admin command and `kman incident this-was-me` still add every place the incident has seen when they run: a terminal asks about the places it listed, and a thief’s detection in between is added with them. The hold is the dashboard’s, and between its last read and the command’s transaction there are milliseconds, not the minutes a person takes. Other confirmations act on the state at the time of the POST: a credential compromise rotates every key then on the credential, and says which in the modal that shows the new secrets. Five claims the pages make about alerts, repeats, expiry, canaries and known sources were checked against the code (the 10-minute throttle of a canary’s alerts, that acknowledging stops repeats, that an acknowledged incident never expires, that a known source never silences a canary, the retired secret); only the last did not hold, until `retired_secret` was built. The rest of the pages’ sentences were not.

### A stolen session

**Wants.** To keep acting as the operator.

**How.** By the cookie (above), a login link, or a signed-in browser left unattended.

**What it can do.** What the dashboard can, and no more:

- **Read** keys, spend, upstreams, incidents, events and the audit log, with client addresses only if `expose_client_addresses` is on.
- **Add** upstreams and credentials, which carry no traffic until a key is made on them.
- **Listen:** add an alert channel to an address of its own, and from then on receive what kman reports, among it key names, incident evidence with **client addresses** (even while `expose_client_addresses` is off), where canaries are planted and who changed what from where. The channel **stays after the session ends** ([ADR 0018](docs/adr/0018-the-dashboard-manages-alert-channels.md)).
- **Silence:** remove your alert channels, so that nobody is told of anything that follows.
- **Send:** make kman post a test alert to a channel, as often as it likes; and, having added a channel for it, to any `https` address or any `http` port of kman's own machine, learning how it answered.
- **Spend your money:** create a key on an existing upstream, with no cap, and use it through the proxy; loosen any key's policy.
- **Take over traffic:** rotate keys and see the new secrets; disable or revoke keys; run credential compromise with a credential of their own, so your apps' requests go to their account at the provider.
- **Hide:** add known sources, answer "this was me", resolve incidents, reset or revoke a canary, or widen its ignore list.

It cannot read a credential, an existing secret or a channel's address, change where an existing upstream or channel sends, touch admin tokens or settings, take a backup, prune, use the admin API or `/metrics`, or make another login link.

**How long.** Until 12 hours with no request, and never more than 7 days. A thief who keeps using it is stopped only by the 7 days, or by you.

**How you end it.** `kman admin-token rotate <name>` (or `revoke`) ends every session and unused link of that token at once, live streams included. Restarting kman ends every session. Signing out ends only the session in that browser, which is the thief's too only if they copied your cookie. Then read `kman audit`: every change is there under the token's name, and undo what you did not do, and run `kman channel list`: remove a channel you did not add, and add again any that is gone. **Ending the session undoes nothing**: a key the thief created works until it expires (up to the maximum key lifetime) or you revoke it, and a secret they saw by rotating a key works until you rotate that key again.

**Evidence.**

| Test | Proves | Ticket |
|---|---|---|
| `TestDashboardCallsOnlyTheCommandsItIsAllowed` | The dashboard reaches no admin command outside its list | #155, extended by each page ticket |
| `TestEveryActionShowsTheCommandThatDoesIt`, `TestEveryChangeTheDashboardMakesHasACommandCase` | Confirming an action and running the command its confirmation shows leave the same audit log, so a session does nothing the command does not say | #157, extended by each page ticket |
| `TestDashboardBrowserLeakResponse` | Through the real binary, a leak is answered from the incident's page, and every change is audited under the signed-in token's name | #157 |
| `TestRevokeAndCompromiseNeedTheNameTyped` | Revoking and credential compromise change nothing without the name typed, checked by the server | #157 |
| `TestRemovingAChannelNeedsItsNameTyped`, `TestAChannelIsToldBeforeItIsRemoved` | Removing a channel needs its name typed, checked by the server; it is told who is removing it before its address is wiped, and one that does not answer is removed all the same | #218 |
| `TestAChangeOfAlertChannelsIsHigh` | Adding and removing a channel alert at high severity | #218 |
| `TestSessionEndsWhenIdleOrOld` | 12 hours idle, 7 days old, on the test's clock | #155 |
| `TestSignOutEndsTheSession` | The old cookie is refused | #155 |
| `TestRotatingAnAdminTokenEndsItsSessionsAndLinks` | Rotation and revocation end them, and no other token's | #155 |
| `TestLiveStreamDoesNotKeepASessionAlive` | Neither the stream, the aliveness proof nor the session check renews a session, so an open tab goes idle | #156 |
| `TestAnEndedSessionKeepsWhatWasTyped` | A 401 with `Kman-Session: ended` shows the way back over the page, which does not navigate | #156 |
| `TestStreamsAreCappedAndHiddenTabsHoldNone` | A hidden tab holds no stream; one over a limit is refused and the page says live updates are off | #156 |
| `TestStreamsCloseWithTheirSession` | Within a second of sign-out or rotation, 15 seconds of a timeout | #156 |
| `stream_probes.py`, `slow_stream_probe.py` | A real stream, even one whose client reads nothing, closes within 0.12 s of its admin token’s revocation and within 0.02 s of its rotation, and the cookie is refused with `Kman-Session: ended` | v0.3.0 review |
| `TestTheStreamsAreCapped` | 6 streams a session and 64 in all; a page's new stream replaces its old one; none while kman stops | #156 |
| `TestAnAnswerOfAnEndedSessionIsShownOverThePage` | An ordinary request's 401 does the same as a stream's | #156 |

**What is left.** A change of channels is only as loud as the channels you had: a thief who adds one is heard by those that take high severity, and one who removes the only one is heard by its last alert, and not at all if it could not be delivered just then. A test alert is not audited. A replayed cookie makes no new `dashboard.sign_in` entry, and its changes are audited under the same name, and often from the same loopback address, as yours. Some of what it can do alerts only at low severity: creating a key or a canary, changing a key's policy, **widening a canary's ignore list**, adding an upstream and acknowledging an incident. Set a channel's `min_severity` to low to hear of those.

## Assumptions

kman is only as safe as these hold:

1. **The host is not compromised,** and its user accounts are separate. Someone who can read your files as you owns the install.
2. **TLS is in place wherever a key crosses a network.** kman serves plain HTTP on loopback by default, and a virtual key sent over an open network is a stolen key. The proxy listener can be exposed with no warning (L-3): put TLS in front ([TLS and reverse proxies](docs/operator-guide/tls.md)).
3. **You keep the master key apart from the data directory,** and keep an offline copy.
4. **The provider tells the truth about usage,** because kman charges what a response reports (and, where it reports none, the whole reservation).
5. **The clock is right.** Expiry and spend periods follow it.

## What v0.1.0 does not do

Detection, soft budgets and expiry warnings, address locks, the dashboard, leak scanning, backup and restore commands, and realtime (later builds add all but detection, the dashboard and realtime): [the list, and what to do meanwhile](docs/v0.1.0-scope.md). The review did not cover Windows or macOS behaviour, whether the systemd and Docker guides run end to end (no CI job runs `rekey` in them), or what a live provider really sends: the test transcripts are written from the SDKs' types, not captured.

## How this was checked, and what to rerun

Kept as tests or scripts so they can be rerun:

- the **planted-secrets session** (`e2e/secrets_test.go`): add any new secret-bearing surface to it;
- the **network recording** (`scripts/record-network.sh <kman> [--control]`, Linux, user namespaces): run before each release; it now also drives the dashboard and `kman demo`;
- the **probes of the v0.3.0 review** (`scripts/review-v0.3.0/`): a throwaway install, probes of the shell, streams and slow connections, hostile text through the real binary into Chrome and Firefox, the OWASP ZAP scans, and the browser checks of ADR 0016 (the harness on `research/dashboard-browser-checks`), run again before a release that changes the dashboard’s sign-in or its pages’ scripts;
- the **regression tests** for the body and listener limits (`internal/gateway/bodyhold_test.go`, `cmd/kman/listener_test.go`);
- the test that fails if the docs or the program's output name a command this release does not ship (`cmd/kman/unshipped_test.go`).

The open findings of v0.1.0 (7 medium, 7 low) are listed in full, with suggested mitigations, in [its review](docs/security-review-v0.1.0.md#findings). [The review of v0.3.0](docs/security-review-v0.3.0.md#findings) covers the dashboard: no critical or high finding, one medium and five low fixed, two low open.
