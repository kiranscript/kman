# The dashboard

The dashboard is kman's web interface, served by kman itself: nothing to install, no Node, no CDN, and it works with the network off. It is for watching your keys and answering a leak: who uses each key and from where, what needs attention, and the button for each answer. Everything it does is also a command (see [each action's command](#each-actions-command)), and it shows the command beside every action.

Want to see it before you trust kman with a real key? [Try the demo](#try-it-first-kman-demo).

## Opening it

```sh
kman
```

At a terminal, plain `kman` says where the install stands and then opens the dashboard on the next step, or on the most urgent open incident. `kman --no-open` prints the status alone. So does `kman` with its input or output piped or redirected, which never makes a sign-in link. To open the dashboard and nothing else:

```sh
kman dashboard
```

Either way kman makes a single-use sign-in link and opens it in your browser. The browser shows a page with one **Sign in** button; press it. (Nothing signs you in by itself, so a link in your history or a log does nothing until someone presses the button, and only once: the link works for 60 seconds.)

The dashboard is served on the admin listener, at `http://kman.localhost:8081` on a default install. `kman.localhost` is a name your browser sends to your own machine, so no setting is needed, and its cookie reaches no development server you run on `localhost`. Chrome, Edge, Firefox and Safari 26 and later open it. **Safari before macOS 26 cannot**: use another browser, or set `dashboard.url: http://localhost:8081`, which gives up the separation from other servers on `localhost`.

`kman dashboard --next /ui/keys` signs you in and goes to that page instead of Needs attention. The path must be one under `/ui/`.

### Over SSH, under WSL, or with no browser

When kman has no browser to open (no desktop session, WSL, `--print-link`), it prints the link, and only the link, if its admin listener is on that machine's loopback and you are not in an SSH session. That is the one line to act on before the link expires.

To reach a dashboard on another machine, run `kman dashboard --remote` (it implies `--print-link`). It prints the link and then the notes below, and prints them without the flag in an SSH session (`SSH_CONNECTION` or `SSH_TTY` is set) or when the admin address kman uses is not a loopback one. The tunnel to open first:

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:8081:127.0.0.1:8081 -L "[::1]:8081:127.0.0.1:8081" user@host
```

Then open the printed link on your own machine. The tunnel carries both loopback addresses because a browser uses either: with one, another program on your machine that holds the other would be the dashboard to your browser. On a machine with no IPv6 loopback, `kman dashboard --remote` also prints a command with the second `-L` left out, marked as for such a machine only. Under WSL2, Docker Desktop and virtual machines the browser's loopback is another machine's, which kman cannot check, so `kman dashboard --remote` says so.

If a browser opened but showed no dashboard, run `kman dashboard --print-link`. (A browser installed as a snap or flatpak may not read the hidden directory the link's forwarding page is written to.)

### Signing in with no terminal

A signed-out page leads with the command to run. Under **No terminal?** it keeps a form for an admin token (`kman admin-token create` makes one), for the case where you cannot run a command. Prefer the command: signing in by link means you never type a long-lived token into a web page.

## Sessions

A session lives in kman's memory, so **it ends when kman stops**: after a restart or an upgrade you sign in again with `kman dashboard`, and a browser tab that was open says so and shows the command. It also ends after 12 hours without a click, after 7 days, when you press **Sign out**, and when the admin token it was made with is rotated or revoked. Sign-in is recorded in the audit log (`kman audit`, `dashboard.sign_in`); a timeout is not.

What you do in the dashboard is done as that admin token, from your browser's address, and is audited like a command: there is no separate "via dashboard" mark.

## What it shows

- **Needs attention** (`/ui/`): open incidents, most severe first; an "Alerts are off" item while no alert channel exists; then keys at risk with their reasons; then models without a price; then what was resolved lately. With nothing selected it shows today's spend and how many incidents are open and keys active. Opening an incident shows a checklist (seen it, was this you, contain, replace the secret, did the real credential leak, close it), then the evidence in plain sentences with the raw values beneath. Each step asks before it acts and shows its command. An incident no [alert channel](alerts.md) was told of says so at the top. [Incidents](incidents.md) explains what kman raises.
- **Alert channels** (`/ui/alerts`, from the top of Needs attention): where kman [tells you](alerts.md) about a leak. Add a Slack or signed-webhook channel (the address is typed without echo and never shown again), send it a test alert, or remove it, which asks for its name and tells the channel first. A session can therefore say where kman reports and stop it reporting: see [what a stolen session can do](../../THREAT-MODEL.md#a-stolen-session).
- **Keys** (`/ui/keys`): every key with its state, upstream, when and where it was last used, and why it is at risk. A key's page shows where it is used, who called it in the last 7 days, its incidents, gauges for spend and expiry, its policy, its known sources and its rotation history. **Create a key**, **Edit policy**, **Disable**, **Enable**, **Rotate** and **Revoke** are there. [Canaries](canaries.md) and [known sources](incidents.md#known-sources) are under Keys. A key created here starts with a $5 daily [spend cap](../policy.md), which you can change or clear. A capped key refuses requests kman cannot price, such as `GET /v1/models` or a model with no price, and on an upstream kman cannot price no cap is set. `kman key create` sets none.

Where a key's page says it is at risk, each reason links to the field of **Edit policy** that answers it. With [client addresses turned on](incidents.md) (`kman settings set expose_client_addresses true`), **Allowed networks** offers the networks the key has been used from, to add with a click. Add only those you know: a network whose requests kman refused is not offered, nor one an incident saw, but a thief whom kman forwarded before you locked the key is counted like anyone.
- **Upstreams** (`/ui/upstreams`): each upstream with its credentials. **Add an upstream** is one page with three sections (the upstream, its credential, a first key), each saved on its own. **This credential leaked…** runs [credential compromise](rotation.md).
- **Live feed** (`/ui/feed`): requests as `kman events --follow` shows them, narrowed by key and by outcome. A request that used a canary, looks like an open incident or was refused is marked, with the reason. It can be paused.
- **Audit log** (`/ui/audit`): every change, who made it and what it changed, as `kman audit` shows them.

The pages follow changes as they happen. A part of the page you are typing in or pointing at is not redrawn under you, and rows that would push the ones you are reading wait behind a button over the list. It says **N new** (for example **2 new**) when new rows are waiting, and **Update the list** when the list only needs to be put in order or has lost rows. Press it to show the list as it now stands.

## Each action's command

The command shown is the one that does the same thing, and a test runs each beside its button and compares what they leave in the audit log. Keys are named by their id (`kman key list` shows them), which never changes.

| In the dashboard | The command |
|---|---|
| Acknowledge an incident | `kman incident ack <id>` |
| Yes, this was me | `kman incident this-was-me <id> [--add-known-sources [--install-wide]]` |
| Resolve an incident | `kman incident resolve <id> --as confirmed\|false-positive` |
| Disable, enable a key | `kman key disable <key> [--incident <id>]`, `kman key enable <key>` |
| Rotate a key's secret | `kman key rotate <key> [--grace 24h] [--incident <id>]` |
| Revoke a key | `kman key revoke <key> [--incident <id>]` |
| Create a key | `kman key create <name> --upstream <upstream> …` |
| Edit a key's policy | `kman key update <key> --policy '…' --if-revision <revision>` |
| Arm a fired canary again | `kman canary reset <key id>` |
| Create a canary | `kman canary create …` |
| Add or remove a known source | `kman known-source add <kind> <value> --label <text>`, `kman known-source rm <id>` |
| Add an upstream, a credential | `kman upstream add …`, `kman credential add <name> --upstream <upstream>` |
| A credential leaked | `kman credential compromise <credential> [--incident <id>]` |
| Add, test, remove an alert channel | `kman channel add <name> --kind slack\|webhook`, `kman channel test <name>`, `kman channel rm <name>` |

A secret (a new key, a rotated key, a new canary's lines, a replacement credential) is shown once, in a dialog, and is never in a page's address, a cookie or a log. Those actions need the page's script, since a form with no script has nowhere safe to show it.

## What it cannot do

The dashboard asks the admin service for a fixed list of commands, and a test holds it to that list. It has **no route to** admin tokens or login links (a session cannot make another), settings, price overrides, backup, restore or prune. It **never changes where an existing upstream sends requests** (`kman upstream update` and `sync`), which would send a stored credential somewhere new, and it removes no upstream or credential. For those, use the CLI. Models without a price are listed with the `kman price set` command to run, since the dashboard sets no price.

It is for one operator on a machine they control. It is not a multi-user system: every session acts as an admin token, and an admin token can do everything the dashboard can.

## Turning it off, or moving it

It is on by default wherever the admin listener is a TCP address. In `kman.yaml`:

```yaml
dashboard: false            # serve no dashboard at all
```

```yaml
dashboard:
  url: https://kman.example.com   # the address you open it at
```

- `dashboard.url` is an origin with no path: `https`, or `http` only for a name that is loopback. Set it when the dashboard is behind a [reverse proxy](tls.md) (which must pass the browser's `Host` header on unchanged), when the admin listener has TLS (kman has no certificate for `kman.localhost`), or to use `localhost` in Safari before macOS 26. With it set, [alerts](alerts.md) link to their incident's page.
- `dashboard.trusted_proxies` is a list of addresses or networks, such as `10.0.0.0/8`, of reverse proxies in front of the dashboard. It is **not** the proxy listener's `trusted_proxies`, and it is empty by default: kman records the address of the connection as the browser's address in the [audit](../cli.md), so a program on your machine that has a session cannot write another address there by sending `X-Forwarded-For`. Behind a [reverse proxy](tls.md), name the proxy here, or every change is audited as made from the proxy; kman then believes `X-Forwarded-For` only on a connection from it, and reads it from the right as `trusted_proxies` does. Restart kman after editing.
- When the admin API is a Unix socket there is no admin port to serve it on: set `dashboard_listen: 127.0.0.1:8082`, with its own `tls.dashboard` if you like.
- On a loopback address kman listens on both `127.0.0.1` and `[::1]`, and **refuses to start if another process holds either**, since whoever holds the other is the dashboard to a browser that tries it first. `dashboard: false` avoids the check. A published container port needs both addresses published.
- A `dashboard.url` that kman cannot serve (a path, or `http` to a name that is not loopback) gives no dashboard, and kman logs why.

The sign-in and every protection the dashboard has are explained in [ADR 0016](../adr/0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md) and [the threat model](../../THREAT-MODEL.md#dashboard).

## Try it first: `kman demo`

```sh
kman demo
```

`kman demo` runs a **throwaway install**, with a mock upstream and fake data, and opens its dashboard. It has already seen a week of traffic and has three things for you to answer: a **decoy key was used** (a canary, fired), a key was used from **a country it had never been used from**, and another from **a program it had never been used by**. The first screen says where to start. Open the decoy key's incident and answer it: acknowledge it, then close it.

- **It is a second kman, never yours.** It makes its own directory in your temporary directory, with its own master key, and reads and writes nothing of an install you have, so it runs on a machine that has one. It refuses `--config-dir`, and it ignores `KMAN_ADMIN_URL`, `KMAN_ADMIN_TOKEN` and every other `KMAN_` setting.
- **Nothing leaves the machine.** The upstream is a small server inside the demo, on a free loopback port, and the places and organisations in it are made up (documentation addresses and AS numbers that belong to no one). It uses free ports, free on both loopback addresses.
- **Every page says DEMO**, and so does every command you run for it.
- **The commands it shows name its install** with `--config-dir <the demo's directory>`, so a command copied from the demo reaches the demo and never an install of yours. They work in another terminal while the demo runs, whatever `KMAN_ADMIN_URL` says there.
- **Ctrl+C stops it and deletes everything.** A closed terminal does too. If kman is killed outright (`kill -9`), the directory `kman-demo-<digits>` stays in your temporary directory; delete it.
- `kman demo --print-link` prints the sign-in link and the tunnel command instead of opening a browser.

The demo shows what kman really does, so it holds only what kman raises: a canary's use, a new country (with its new network operator and network), and a new client. It has no rate or spend spikes and no auto-disable, since kman has none.
