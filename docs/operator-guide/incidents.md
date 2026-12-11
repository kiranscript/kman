# Incidents and known sources

When something about a key looks wrong, kman opens an **incident**: one case per key, which groups everything that fired for it until you close it. What fires one is a [canary](canaries.md) being used, or a [location rule](#location-rules): a key turning up from a new country, ASN, network or client. The rate and spend rules will raise detections into the same incidents.

An incident has a plain number, such as `7`, which every alert and command uses.

## How an incident behaves

- **One unresolved incident per key.** A new detection for a key joins its open incident. Only once you resolve it (or it expires) does the next detection open a new one.
- **It alerts when it opens and when it escalates.** It escalates when a detection has a higher severity (`low`, `medium`, `high`, `critical`), comes from a rule the incident has not had, or arrives after an hour of silence. A repeat of a rule it already has only adds to a counter, so a leak that keeps firing is one alert and a count, not a flood. [Alert channels](alerts.md) take incident alerts by their `--min-severity` like any other.
- **`kman serve` logs it.** When an incident opens or escalates, the server's log gets one line, at `WARN` (at `ERROR` when the incident is critical, as every canary's is), so a leak shows in the terminal that runs `kman serve`, in `journalctl` and in `docker logs` with no channel set up:

  ```
  level=WARN msg="incident opened" id=7 severity=high rule=new_country key=deploy-env dashboard=/ui/incidents/7
  ```

  A repeat logs nothing. The line has no client address, whatever `expose_client_addresses` says; `kman incident show 7` has what the detection saw. A key is named as everywhere else, a canary with no name by where it was planted.
- **Quiet** means an hour without a firing. It is for display, and `kman incidents` says so.
- **It expires if nobody looks.** An incident that you have not acknowledged, that is not critical, and has been quiet for 7 days is resolved as `expired` by `kman serve` (it checks every 15 minutes). **Acknowledged incidents and critical ones, which is every canary's, never expire.**
- **Its states** are `open`, `acknowledged` and `resolved`, and a resolved incident says how it ended: `confirmed`, `false positive` or `expired`.

## See them

```sh
kman incidents              # newest first
kman incidents --open       # only those not resolved
kman incidents --follow     # print changes as they happen, until you press Ctrl-C
kman incident show 7        # one incident: its detections and what was done about it
```

```
ID  KEY              STATE         SEVERITY  RULES   DETECTIONS  OPENED             LAST FIRED
7   deploy-env (Q3…) open          critical  canary  3           2026-11-05T08:30Z  2026-11-05T08:41Z
```

`incident show` prints the timeline: each detection with what it saw (country, AS and its organisation, client, and what a rule observed against the baseline), and each action taken on the incident, with who did it and when. The kman's own steps are by `system:detect`.

`incident show` ends with **Next:** the steps of the dashboard's response checklist that are still to take, numbered, each with its command: acknowledge it, say it was you, stop the key, replace its secret, ask whether the real credential leaked, close it. A canary's has *Find who could read* the place it was planted. A step already done is not listed, nor one that no longer applies (a secret kman refuses already is not stopped or rotated), and a closed incident keeps only the credential question. When this server serves the dashboard it adds `Or open it: kman dashboard --next /ui/incidents/7`.

**Client addresses are personal data**, so `incident show` and the admin API leave out the address and network of what a detection saw, and say so, unless you turn on `kman settings set expose_client_addresses true` ([ADR 0010](../adr/0010-client-addresses-are-opt-in-on-the-admin-api.md)). The country, the AS, the client and what a rule observed are always shown. An *alert* to your own channel does name the address: it is how you know who used the key.

Plain `kman` leads with an unresolved incident, before any step of setting up: it says how many are open, names the most severe (a canary by its name, or by where it was planted when it has none) and gives the command to open it: `kman dashboard --next /ui/incidents/7`, or `kman incident show 7` when this server serves no dashboard. At a terminal it then opens that page itself, unless run as `kman --no-open`.

`--follow` asks kman every 2 seconds and prints a line each time an incident opens, escalates, is acknowledged or is resolved. A repeat is not a change and prints nothing. It watches the newest 200 incidents; with `--open`, one that newer incidents push past those is still reported when it changes or is resolved, which can take a few polls when there are more than 500 of them. `--json` prints one incident per line.

## Respond

| You want to | Run |
|---|---|
| Say you have seen it | `kman incident ack 7`: repeats already do not alert, and acknowledging stops it expiring. An escalation still alerts. A canary is different: its further uses still alert, at most once every 10 minutes, acknowledged or not. |
| Stop the key for now | `kman key disable <key> --incident 7`: the incident stays open, with the disable on its timeline. |
| Replace the key's secret | `kman key rotate <key> --incident 7`: resolves it as confirmed. |
| End the key | `kman key revoke <key> --incident 7`: resolves it as confirmed. |
| Replace a leaked credential | `kman credential compromise <credential> --incident 7`: resolves it as confirmed. |
| Close it as real | `kman incident resolve 7` (the default is `--as confirmed`) |
| Close it as not a problem | `kman incident resolve 7 --as false-positive` |
| Say it was you | `kman incident this-was-me 7` |

`--incident` checks that incident 7 exists, is about that key (for a compromise, a key on that credential) and is not resolved, before it changes anything. Every audit entry the command writes carries the number, so `kman incident show 7` lists it, and `kman audit` shows it. Without `--incident` the same commands do exactly what they did before and leave incidents alone.

**Resolve says what you decided.** *Confirmed* means it was real. *False positive* means it was not, and (once kman learns baselines) it lets what the incident held out of the baseline back in, so it is not the default.

### This was me

```sh
kman incident this-was-me 7
kman incident this-was-me 7 --add-known-sources
kman incident this-was-me 7 --add-known-sources --install-wide --kinds country,asn --label "Berlin office"
```

It resolves the incident as a false positive. With `--add-known-sources` it also adds what the incident saw (its countries, its ASNs, its clients, and the network of an address) as [known sources](#known-sources), for that key, or for every key with `--install-wide`. `--kinds` picks from `country`, `asn`, `client` and `network`, and `--label` names them (the default says which incident they came from).

Without the flag, at a terminal, kman lists what it saw and asks `[y/N]`; in a script it asks nothing, resolves, and prints the command to add them. You can run it again on an incident already resolved as a false positive to add them later.

What each one silences depends on its kind ([known sources](#known-sources)): the country, ASN and client each only their own rule, and the network (a CIDR) anything new from inside it.

Two limits are deliberate. A **network** is added only with `expose_client_addresses` on (kman says it skipped one), because adding it would show it to anyone who can list known sources. And a **canary's incident takes no known sources**: `this-was-me` still resolves it if you tested your own canary, but `--add-known-sources` is refused.

## On the dashboard

See [the dashboard](dashboard.md) for opening it and signing in; `kman demo` shows a leak found and answered on fake data.

`kman dashboard` opens **Needs attention**: the incidents not yet resolved, most severe first, then the keys at risk, then what was resolved lately. It changes as incidents open, escalate and are resolved. An incident's page is `/ui/incidents/7`, the link an alert carries when `dashboard.url` is set.

The page walks you through the answer first: seen it, was this you, contain it, replace the secret, did the real credential leak, close it. Below that it says what happened, in sentences with the recorded values beneath. Each step says what it will do, what it will not touch and whether it can be undone before you confirm it, and shows the `kman` command that does the same. Revoking a key and replacing a credential also ask you to type its name. A new secret is shown once. A canary's page is shorter, and names where the canary was planted.

Rotating or revoking resolves the incident. Its page keeps the checklist, so that you can still answer whether the real credential leaked.

Under **Keys**, **Known sources** (`/ui/keys/known-sources`) lists every [known source](#known-sources), those "this was me" added among them, with who added it, and adds and removes them. Removing one does not make a place new that a key has already been used from. [Canaries](canaries.md#on-the-dashboard) are under Keys too.

The **Live feed** shows each request as `kman events --follow` does, and marks those worth a look, with the reason: a canary key used, a request like what an unresolved incident saw (the same country, network operator and client; a new network only while client addresses are shown), and every refusal. A mark leads to the incident or the key. Pause holds new requests back and counts them. The page starts with the newest 100, keeps 500, and shows the command that lists older ones; if it falls behind it says how many it missed.

The **Audit log** shows every change as `kman audit --follow` does, with who made it, what it changed and what was recorded of the change, and narrows by actor and by action.

Needs attention also lists **models without a price**, those kman refused a key with a spend cap or a model list for, each with the [`kman price set`](../cli.md#kman-price-set) command to run (the dashboard sets no price), and says when kman's price data is more than 60 days old.

## An old secret used again

After a [rotation](rotation.md), kman keeps the replaced secret's hash for 30 days. A request that uses it is refused with `invalid_key`, as any bad key is, and raises `retired_secret` on the key's incident, once the grace period (if any) is over:

| Rule | Fires on | Severity |
|---|---|---|
| `retired_secret` | a rotated-out secret, while kman keeps its hash | high, or critical when the rotation answered an incident |

It means someone still holds the old secret. It also shows the rotation worked: the secret opens nothing.

- **If it is yours** (an app, a cron job or a laptop you forgot), give it the new secret and run `kman incident this-was-me <id>`. No known source is added: another use raises an incident again.
- **If it is not,** someone has a copy. Find where they could have read it, and what else was kept there.
- **Do not rotate for this alone.** The old secret is refused already; `kman key rotate` would end the secret your apps use now. Rotate (or disable) only if you think that one leaked too. `kman key rotations <key>` shows when the old secret was replaced.

No learning period and no known source silences it. A key's policy can turn it off: `kman key update my-app --policy '{"detect":{"retired_secret":false}}'`.

A request that names a key's id with any other wrong secret is also recorded against the key (`kman events --key my-app`, `kman key places my-app`), but raises nothing. A key id is not a secret, so where such a request came from is not counted as somewhere the key is used from.

## Location rules

A leaked key turns up somewhere it has never been. kman keeps the **places** each key is used from (`kman key places`), and once a key has been **learned**, the first use from a place it has never been used from is a detection on its incident:

| Rule | Fires on | Severity |
|---|---|---|
| `new_country` | a country the key has never been used from | high |
| `new_asn` | an autonomous system it has never been used from | medium |
| `new_network` | an IPv4 /24 or IPv6 /64 it has never been used from | low |
| `new_client` | a [client](../../GLOSSARY.md) (`openai-python/3`, `curl/8`, `none`) it has never been used by | medium |

Severities are fixed. They compare against the key's places, not against rate or spend.

- **Learning period.** A key's learning period starts at its **first forwarded request** (not when it was created, and not at a refusal) and lasts **7 days**. While it lasts, kman records the places and the rules say nothing. Change it for every key with `kman settings set learning_period 3d` (`none` for no learning period; at most 90 days), and for one key with `"learning_period": "3d"` in its [policy](../policy.md). A key that has only ever been refused has not started learning: nothing is raised for it until a forwarded request has started the period and it has passed. The period is counted from that first request whenever a rule runs, so **raising it puts keys that had already finished learning back into learning** until the longer period has passed (and lowering it ends learning sooner).
- **A refused request counts.** A request an address lock refused, from a place the key has never been used from, raises the rule too, and the detection says it was refused and why. A lock that stops a leak still tells you the key turned up.
- **The first place of a kind counts too, once learned.** A key used only on a private network has no country, so a thief abroad is its first, and that is raised. The places of the request that started learning, and anything seen while learning, are the baseline. It follows that **adding a GeoIP database after your keys have finished learning raises one incident per key, with the new country and new ASN rules,** at its next request, and upgrading from a build that recorded no [clients](../../GLOSSARY.md) raises one new client per key. Resolve each with `kman incident this-was-me <id>`, and [install GeoIP before you create keys](geoip.md#geoip-and-the-location-rules).
- **Known sources silence what they name.** A [known source](#known-sources) that is a CIDR containing the request's address silences everything new about the request. A country silences only a new country, an ASN only a new ASN, and a client only a new client: a known country does not hide a new ASN or client from the same request, and only a CIDR hides a new network. The request's places are still recorded, so they are not new the next time either.
- **Turn a rule off for one key** in its policy: `kman key update my-app --policy '{"detect":{"new_client":false}}'` (`new_country`, `new_asn`, `new_network`, `new_client`, and `retired_secret` [above](#an-old-secret-used-again)). A canary has no rules to turn off and is not watched by these: its use is its own critical rule.
- **One alert for one request.** A request that is new in several ways at once (a thief's first request usually is) is one alert for the highest severity, and its incident lists every rule that fired. A flood of new places at one key (rotating proxies) is bounded: past 100 requests of a key in one batch of events as they are written (500, or up to 10,000 after a failed write), only a rule not yet raised in the batch is raised again, and every place is still recorded.

The alert says which key, what is new with its label (an AS's organisation), the places the key normally uses (its busiest three of that kind and how many more), where the request came from, and how to contain it:

```
[HIGH] Incident opened
Key: deploy-bot (a1b2c3d4)
Rules: new_country, new_network
New place: new country FR
Usually used from: US (412 requests), DE (88 requests)
From: 203.0.113.9
Network: 203.0.113.0/24
Country: FR
ASN: AS64500 Example Net
Client: openai-python/3
Detail: the request was refused (address_not_allowed)
kman incident show 7
kman incident ack 7
kman key disable a1b2c3d4 --incident 7
kman key rotate a1b2c3d4 --incident 7
kman incident this-was-me 7
```

If the place is yours, `kman incident this-was-me 7` resolves it, and the place is not new again; `--add-known-sources` also records it as legitimate, for other keys too with `--install-wide`. Networks are addresses and so personal data: the alert to your own channel names them, but `kman incident show` and the admin API leave out the address, the network and (for a new network) the networks the key normally uses unless `expose_client_addresses` is on. Everything else, such as the country, the AS and the client, is always shown.

What these rules cannot do: a place that was in the key's places while it was learning is normal to them, so a key that leaked in its first week is not caught by a location rule (a [canary](canaries.md) is the answer to that), and a client is the caller's own claim, which a thief can copy. [ADR 0015](../adr/0015-the-location-rules-run-in-the-transaction-that-records-a-new-place.md) has the reasoning.

## Known sources

A known source says something is legitimate, so the location rules do not raise it. A known **CIDR** covers the whole request from inside it, so a CI network's addresses stay quiet even from a new country; a known **country**, **ASN** or **client** covers only a new place of its own kind. It is a labelled **CIDR, country, ASN or client**, for every key or for one.

```sh
kman known-source add cidr 203.0.113.0/24 --label "CI runners"
kman known-source add country DE --label "Berlin office" --key deploy-bot
kman known-source add asn AS3320 --label "Telekom" --key deploy-bot
kman known-source add client curl/8 --label "our health check"
kman known-source list
kman known-source list --key deploy-bot    # every key's, and this key's
kman known-source rm 4
```

| Kind | What matches | What it silences | Limits |
|---|---|---|---|
| `cidr` | the address is inside the network (a bare address is a /32 or /128) | every location rule, for requests from inside it | no wider than an IPv4 /16 or an IPv6 /32 |
| `country` | the request's country | `new_country` for that country | two capital letters, such as `DE` |
| `asn` | the request's AS number | `new_asn` for that AS | a number, with or without `AS` |
| `client` | the request's [client](../../GLOSSARY.md), as events record it | `new_client` for that client | a product and major version such as `curl/8`; `none` and `unknown` are refused |

These bounds are what keeps a known source from silencing everything: a `/8` of addresses or "every request with no `User-Agent`" would blind the rules. There are at most 200 for each scope (every key, or one key), and each needs a label. Adding and removing one is audited.

A known source is for the *baseline* rules (the location rules). It never makes the rate and spend rules ignore a place, and it **never silences a canary**: nothing does except the canary's own [ignore list](canaries.md#your-own-scanners).

## See also

- [ADR 0014](../adr/0014-an-incident-is-one-case-per-key-and-an-operator-answers-it-with-commands.md): why it works this way.
- [Alerts](alerts.md), [canary keys](canaries.md), [rotating keys and replacing a leaked credential](rotation.md).
- [CLI reference](../cli.md) and [admin API reference](../admin-api/README.md).
