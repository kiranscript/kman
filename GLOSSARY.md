# kman

kman is a self-hosted proxy that holds real upstream API keys and hands apps virtual keys, and shows from where and by what each is used, so a leaked key can be spotted and killed in one command; spend caps bound what a leak can cost.

## Language

### Keys and tokens

**Virtual key**:
The secret an app sends to kman in place of a real upstream key. It is shown once; kman keeps only its hash.
_Avoid_: Token, API key (ambiguous with the real key)

**Key id**:
The non-secret handle inside a virtual key, used to look it up and to refer to it safely in logs, alerts, and UIs.
_Avoid_: Key name (a name is a separate, operator-chosen label)

**Canary key**:
A virtual key whose only purpose is to raise an alert when anyone uses it. Nothing in the key itself distinguishes it from a standard virtual key. It has no credential, so it forwards nothing, and it never expires. An operator plants it where a leak would find it and records where, and it is **armed** until it is used and **fired** after, until it is reset. A name is optional: a canary with none is called by where it was planted.
_Avoid_: Honeytoken, decoy key, canary token

**Ignore list**:
A canary's list of addresses and networks whose use does not fire it, such as the operator's own scanners. The use is still an event. It is the only thing that silences a canary: a known source never does.
_Avoid_: Allowlist, known source (a known source is for the baseline rules and never applies to a canary)

**Address lock**:
A virtual key's list of the networks (`allowed_cidrs`) and countries (`allowed_countries`) it may be used from. A request from anywhere else is refused before its body is read, and each lock that is set must hold. A key with neither is open to every address.
_Avoid_: Allowlist (that word is for models and routes), IP restriction

**Revision**:
What stands for a virtual key's policy and expiry as they were read: it changes when either does, and with nothing else. An update given a revision is refused if either has changed since.
_Avoid_: Version (a policy's version is the format it is written in), generation

**Child key**:
A short-lived virtual key minted from another virtual key, so a less-trusted client such as a browser can open a realtime session without holding the parent. It can only narrow its parent's policy, and its spend counts against the parent. Unlike other virtual keys, a child key is recognisable as one.
_Avoid_: Ephemeral token (that is the provider's own concept)

**Realtime session**:
One long-lived connection, over WebSocket or brokered WebRTC, through which an app talks to an upstream's realtime API. It is metered and capped while it runs, not only at the end.
_Avoid_: Stream (a streamed HTTP response is a different thing), call

**Admin token**:
A named secret an operator uses to manage kman. An install can have several, and the proxy never accepts one as a virtual key.
_Avoid_: Admin key, master key (the master key is a different secret)

### Operating kman

**Operator**:
The person who runs a kman install and manages its upstreams, credentials, and virtual keys.
_Avoid_: Admin, user (an app using a virtual key is not an operator)

**Data directory**:
Where kman keeps its database. Anything in it may end up backed up, synced, or shared, so the master key never lives there.
_Avoid_: State dir

**Config directory**:
Where kman keeps its configuration (`kman.yaml`) and file-based master key, apart from the data directory.

**Admin API**:
The single interface through which every change to a running kman is made. Programmatic clients authenticate with an **admin token**, while the **dashboard** uses the same underlying service path.
_Avoid_: Management API, control plane

**Audit log**:
The append-only record of every change made to a kman install, each entry naming its actor.

**Actor**:
Who made a change: the **operator** in the **dashboard**, an **admin token** by name, or kman itself acting on a detection.
_Avoid_: User, admin (too vague)

**Dashboard**:
The web interface, served by kman itself, through which an **operator** manages an install, watches keys, and responds to leaks. Plain `kman` launches and opens it directly, and the operator signs in using browser-native password authentication.
_Avoid_: Web UI, console

**Demo**:
A throwaway install made by `kman demo` in a temporary directory, with a mock upstream and fake data, a week of traffic behind it and a few leaks to answer. It is never an install of the operator's: it reads and writes nothing of one, shows "DEMO" on every dashboard page, and is deleted when it stops.
_Avoid_: Sandbox, trial, test install

**Dashboard session**:
A browser's signed-in state, created by browser-native password authentication and persisted in the database so it survives restarts. Each session is revocable and ends on expiry, sign-out, password change or reset, or a **restore**.
_Avoid_: Session (alone it means a realtime session)

**Exposure**:
How easy a working virtual key would be to abuse if it leaked: open to every address, never expiring, or unused for 30 days. The dashboard's **Exposure** view and `GET /admin/v1/exposure` list each finding with its recommended remediation.
_Avoid_: Risk score, key at risk (that is the state of a key, and an exposure finding is one rule it breaks)

**Backup**:
A consistent copy of the database, taken while kman runs. It holds ciphertext only and opens only with the master key it was made under, which is not in it.
_Avoid_: Export, dump, snapshot

**Restore**:
Replacing the database online with a **backup** while kman runs, verified against the active **master key** before live data changes. Everything written after the backup is gone, the replaced database is kept aside, and active **dashboard sessions** are ended.
_Avoid_: Import, recover

**Retention**:
How long kman keeps the data that grows: events, hourly usage and delivered alerts are pruned past their windows, and daily spend, key places, incidents and the audit log are kept forever. Manual pruning (`POST /admin/v1/prune` or **Maintenance → Prune** in the dashboard) prunes by a date of the operator's own.
_Avoid_: Cleanup, expiry (that is a key's)

**Safe mode**:
Running the Node.js kman executable with V8's runtime JIT compiler disabled (`--node-options=--jitless`) so systemd's `MemoryDenyWriteExecute=yes` stays enforced. It is the default in the packaged Linux systemd service and is measured at 32 concurrent streams.
_Avoid_: Restricted mode, hardened mode

**Fast mode**:
Running the Node.js kman executable with V8's runtime JIT compiler enabled. It is the default everywhere outside the packaged Linux systemd service (`kman`, `kman serve`, `kman service`, Docker, macOS, Windows), an explicit opt-in there via `/usr/lib/kman/fast-mode.conf`, and is measured at 128 concurrent streams.
_Avoid_: Unsafe mode, unhardened mode

**Gateway thread**:
The main thread inside the kman process that owns the proxy listener, immutable registry snapshot, rate limiter, spend reservations, and live credentials. It does no database work, so dashboard queries and backups cannot stall proxied requests.

**Control thread**:
The worker thread inside the kman process that owns the SQLite database, `admin`, `detect`, `alerts`, and the admin and dashboard listeners. It sends snapshot updates to the gateway thread and waits for confirmation before answering mutations. Backups run on a separate backup worker thread.

### Upstreams and credentials

**Upstream**:
The fixed service a credential's requests are forwarded to.
_Avoid_: Provider, backend, destination

**Preset**:
A built-in template for a well-known upstream: where it is and how it authenticates. An upstream copies its preset once, when it is added, and changes only when the operator syncs it.
_Avoid_: Provider profile

**Credential**:
The real secret for one upstream, held by kman and never shown to apps.
_Avoid_: Real key, provider key

**Master key**:
The secret that unlocks every credential kman holds. It is supplied by a key source and never stored alongside kman's data.
_Avoid_: Encryption key (too vague), admin token (a different secret)

**Data key**:
The key that encrypts credentials. It is stored only in wrapped form, encrypted under the master key.

**Key source**:
Where kman obtains the master key at startup: a file, systemd-creds, an environment variable, or a passphrase.

**Rekey**:
Replacing the master key and the data key together, so every credential is re-encrypted.
_Avoid_: Rotation (rotation is for virtual keys and credentials)

**Credential compromise**:
The response to a leaked credential: kman replaces the credential and rotates every virtual key that uses it in one step.

### Lifecycle

**Rotation**:
Replacing a virtual key's secret. The key itself, its key id, and everything attached to it (spend, baseline, incidents, audit history) stay the same.
_Avoid_: Reissue, regenerate (both suggest a new key)

**Grace period**:
The window after a rotation during which the previous secret is still accepted alongside the new one.

**Maximum key lifetime**:
The install-wide limit on how long any virtual key may stay valid. No key can be set to outlive it.
_Avoid_: TTL (that is the default expiry, not the limit)

**Key at risk**:
A virtual key whose settings or state would make a leak more costly: open to any address, without a spend cap, close to its cap, or about to expire. Only a key that can be used is at risk, and one on an upstream kman does not meter is not without a cap, since a cap would refuse its every request.

**Retired secret**:
A virtual key's old secret after its grace period has ended. It no longer works. kman keeps its hash for 30 days, and a use of it in that time raises the detection `retired_secret` on the key's incident: high, or critical when the rotation that replaced it answered an incident.

**Without the secret**:
A refused request that named a key's id with a secret that does not work for it. A key id is not a secret, so kman records the request against the key and learns nothing from where it came.

### Detection

**Event**:
The record of one request or realtime session through kman: which key sent it, what was calling, from where, what it was allowed to do, and what it cost. Never its content.
_Avoid_: Log line, request log

**Event feed**:
The events as they happen, or the recent ones: viewed on the dashboard's **Live feed** and served via `GET /admin/v1/events` and `/events/stream` (and `/ui/api/stream`). A request that presented no key kman could identify appears in it marked as having no key, which is how probing shows. A reader that cannot keep up loses events, is told how many, and never slows requests down.
_Avoid_: Request log, activity log

**Place**:
Where a virtual key has been used from, at one of three grains: a country, an autonomous system (ASN), or a network (an IPv4 /24 or an IPv6 /64); and, listed with them, the **client** that used it. A place is **new** the first time a key turns up at it, once its learning period is over, and that is what the location rules raise. kman keeps each place a key turns up at, with when it was first and last seen and how many requests it forwarded and refused, forever (shown on a key's dashboard page and `GET /admin/v1/keys/{id}/places`).
_Avoid_: Source (a known source is an operator's label for a place), location

**Client**:
What is calling a key: the request's `User-Agent` reduced to a product and its major version, such as `openai-python/3`, `anthropic-js/1`, `curl/8` or `python-requests/2`, or `none` when the request sent no `User-Agent`, or `unknown` when it holds no product kman keeps. It is the one header an event keeps, and only reduced (ADR 0012): the header itself is never stored, logged or sent in an alert, and anything in it that is not a product name and a number, such as a key, an address or an email, is cut. A client is a program, not a person, so it is always shown, unlike a client address. It is an app's own claim and no proof of who is calling. Do not confuse it with a client address, or with a client of the admin API.
_Avoid_: User agent, UA, caller for the program alone (a **caller** is the program together with where it called from)

**Caller**:
Who called a virtual key over the last 7 days, as shown on the dashboard's key page and returned by `GET /admin/v1/keys/{id}/callers`: a **client** from a country and an autonomous system, and from a client address where those are shown. It counts the requests kman forwarded and refused. It comes from the events kept, so unlike a **place** it does not last.

**Client address**:
The IP address a request came from: the connection's, or `X-Forwarded-For` only through `trusted_proxies`. It is stored on each event, and it is personal data, so the admin API shows which addresses used a key, and the address of each event in the event feed, only when the `expose_client_addresses` setting is on.
_Avoid_: Caller IP, source IP

**Baseline**:
What normal use of one virtual key looks like: its usual request rate, spend, and the places it is used from.

**Learning period**:
The time after a key's first forwarded request (not its creation, and not a refusal) during which kman builds its baseline, and the rules that compare against the baseline only record. 7 days by default: the `learning_period` setting, or the `learning_period` of a key's policy. A key that has only been refused has not started one. It is counted from that first request, so raising it puts a key that had finished learning back into it.

**Location rule**:
A detection rule that compares where a key is used from with its places: **new country** (high), **new ASN** (medium), **new network** (low) and **new client** (medium). After the learning period, the first use from a place the key has never been used from, forwarded or refused, raises it on the key's incident, unless a known source covers it, the key's policy turned the rule off, or the key is a canary. Once learning is over, the first place of a kind counts too; what a key had while learning is its baseline.

**Detection**:
One firing of one rule against one virtual key, with its evidence.
_Avoid_: Alert (an alert is a message sent about an incident)

**Incident**:
The open case for one virtual key that groups its detections until someone resolves it. A key has at most one unresolved incident, with a plain integer id. It opens when a rule first fires for the key and escalates (and alerts) on a higher severity, a new rule, or a firing after it went quiet; a repeat only counts. It is **open** until someone acknowledges it, then **acknowledged**, and ends **resolved** as confirmed, a false positive, or expired. It is **quiet** after an hour without a firing (display only), an unacknowledged one that is not critical expires after 7 days quiet, and a canary's incident is critical, so it never does.
_Avoid_: Alert, event

**Alert**:
A message kman sends to a channel when an incident opens or escalates, or when a spend or lifecycle warning is due.
_Avoid_: Notification, detection

**Warning**:
An alert about lifecycle news rather than a change or a use: a soft budget crossed, a month on course to pass its limit, a key about to expire, or an upstream that refused kman's credential. A channel takes warnings only if its lifecycle toggle is on.

**Channel**:
Where alerts are sent: a Slack address or a signed webhook, with the lowest severity it takes. Its address is sealed like a credential and never shown again. The dashboard calls it an alert channel.
_Avoid_: Destination, integration, sink

**Alert outbox**:
The persisted queue of alerts waiting to be delivered, one entry per channel. An alert is queued in the transaction of the change that raised it, so it is never lost with it, and delivery retries with backoff until it succeeds or is given up on.
_Avoid_: Notification queue

**Priority lane**:
The path that takes the use of a disabled key or a canary key from the gateway to the alert outbox without waiting behind ordinary events. Its alerts say where the request came from (and, for a canary, where it was planted) and never what the request said.

**Known source**:
A labelled CIDR, country, ASN or client that the operator has said is legitimate, either for every key or for one key. The location rules do not raise what it names: a CIDR silences every rule for a request from inside it, and a country, ASN or client silences only a new place of its own kind. A CIDR is no wider than an IPv4 /16 or an IPv6 /32, and the clients `none` and `unknown` are refused, so one cannot silence everything. It never silences a canary: a canary has an ignore list of its own.
_Avoid_: Allowlist (an allowlist refuses everything else; a known source refuses nothing)

**This was me**:
The answer to an incident that the operator caused: it resolves the incident as a false positive and, if asked, adds the places the incident saw as known sources, for the key or for every key (`POST /admin/v1/incidents/{id}/this-was-me` or the **This was me** action in the dashboard). It never adds a known source for a canary's incident.

**Auto-disable**:
kman disabling a virtual key by itself when an incident looks like an attack. It never revokes. A key can have it off, on, or in dry-run.

**Dry-run**:
The auto-disable mode that only records when kman would have disabled the key and how many requests it would have blocked.

### Spend

**Spend cap**:
A hard daily or monthly limit on a virtual key's spend. Requests that would exceed it are refused.

**Soft budget**:
A spend threshold that raises a warning and refuses nothing. A key can have one with or without a spend cap.
_Avoid_: Soft cap (it never caps)

**Hourly usage**:
One key's requests, refusals, errors, tokens and cost for one hour, counted as events arrive. It outlives the events it counts (400 days by default), and it is where "last used" comes from.

**Committed spend**:
What a virtual key has actually been charged in the current day or month.

**Reservation**:
A temporary claim on a virtual key's spend, taken before a request is forwarded and replaced by the actual cost once the response ends.
_Avoid_: Hold, pre-authorization

**Price table**:
The built-in record of what each model costs and how much it can output in one response. It changes only with a kman release.
_Avoid_: Price list, prices file

**Price override**:
An operator's correction or addition to the price table, for the whole install or for one upstream.

**Price multiplier**:
A per-upstream factor on built-in prices and install-wide price overrides, for a regional uplift. It doesn't touch that upstream's own price override or a cost the provider reports.

**Unmetered request**:
A request whose model or price kman can't determine. Keys with a spend cap or a model allowlist refuse it.
