# Quickstart

From nothing to a working, metered virtual key, in about two minutes. You need Linux, macOS, or Windows, a browser, and an API key from OpenAI. (Docker, packages, systemd/launchd/Task Scheduler, Linux library requirements, and other providers: see [install](operator-guide/install.md) and [SDKs](sdks.md).)

kman holds your real API key. Your apps get a **virtual key** instead: one you can cap, watch, and kill without touching the real one.

## Set up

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

What each line does:

1. **The installer** downloads the latest release for your machine, checks its SHA-256, and verifies its signature when `cosign` or `gh` is available (`install.ps1` also unblocks the binary and adds it to your user `PATH`). On Linux, `install.sh` also checks for `glibc >= 2.28`, `libstdc++`, `libgcc`, and `libatomic` (directing musl systems such as Alpine Linux to the Docker image) and exits without replacing any existing binary if something is missing. On Linux/macOS, `install.sh` installs to `/usr/local/bin` if writable or `~/.local/bin` otherwise. Without `cosign` or `gh`, it warns that the signature was not checked and continues; see [Verify a kman release](verify.md).
2. **`kman`** auto-initializes a fresh install (`kman.yaml`, a `master.key` sealed `0600` outside the data directory, and the SQLite store), starts the proxy on `127.0.0.1:8080` and the dashboard on `127.0.0.1:8081`, and opens your browser to the **onboarding wizard** using a one-time setup link (`kman --no-open` prints the URL instead of opening a browser).
   - **Back up `master.key` apart from the data directory** (`~/.config/kman/master.key` on Linux, `~/Library/Application Support/kman/master.key` on macOS, `%APPDATA%\kman\master.key` on Windows): without it nothing in the data directory can be decrypted.
   - Running `kman` again while the server is already running opens the running dashboard instead of failing on a port conflict. To run kman continuously in the background, register it with `kman service install` or run headless `kman serve`.
   - Apps that use a virtual key go through kman for every request, so they stop working while kman is stopped. See [Availability, health checks and break-glass](operator-guide/availability.md).

## Guided browser onboarding

The one-time setup link opens a four-step wizard in the [dashboard](operator-guide/dashboard.md):

1. **Set operator password.** Stored as an Argon2id hash; dashboard sessions persist across restarts and high-risk actions ask for step-up password confirmation. If you ever forget it on the host, run `kman reset-password`.
2. **Connect first upstream & credential.** Choose **OpenAI** (or another preset) and paste your real API key. kman seals it under `master.key` and never reveals it again.
3. **Create first virtual key.** Name it (for example `my-app`) and copy the generated `OPENAI_BASE_URL` and `OPENAI_API_KEY` snippet. **Copy the `kmn_…` key now**: kman stores only a hash and cannot display it again. New keys expire in 90 days by default.
4. **Get told (optional).** Add a Slack incoming webhook or signed `https` webhook under [alert channels](operator-guide/alerts.md) and send a test alert so kman notifies you when a leak or budget threshold fires.

## Use it

Export the two variables the wizard printed (see [SDKs](sdks.md) for Python, Node, and Anthropic):

```sh
export OPENAI_BASE_URL=http://127.0.0.1:8080/v1
export OPENAI_API_KEY=kmn_...
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Say hello"}]}'
```

kman checks the virtual key, forwards the request to OpenAI with your real key, streams the response, and prices usage as it arrives.

## Try it first without a real key

```sh
kman demo
```

`kman demo` starts an isolated throwaway install with a mock upstream, a week of synthetic traffic, and a leaked key incident to investigate, and opens its dashboard. Stopping it (`Ctrl+C`) deletes the temporary data and touches nothing in your real install.

## Cap it, watch it, kill it

Open the key page in the dashboard to:

- Set a **daily or monthly spend cap**, allowed models, path rules, address locks, and rate limits with live **Policy Preview** against recent traffic — see [Policy](policy.md).
- Inspect spend today/this month, callers, known places, and live request events.
- **Disable**, **rotate**, or **revoke** a key with one click (taking effect on the very next request, with no restart).
- For scripts and CI automation, create an admin token under **Settings → Admin tokens** and call the [admin API](admin-api/README.md) (`Bearer kma_…`).

## Something wrong?

| You see | It means |
|---|---|
| `kman: command not found` | The installer told you where it put `kman`; add that directory to your `PATH` or open a new shell. |
| Browser setup link expired | Restart the unconfigured server or complete setup via the current link printed on stdout / in server logs. |
| `invalid_key` (401) | Your app is not sending the `kmn_…` virtual key created in onboarding, or left the provider's raw key in `OPENAI_API_KEY` after switching `OPENAI_BASE_URL`. |
| `upstream_unavailable` (502) | kman could not reach the upstream. Check network connectivity. |
| An error from OpenAI itself | Your real provider credential is invalid or revoked; replace it on the **Credentials** page in the dashboard. |

## Where next

- [Install](operator-guide/install.md) for Homebrew, `.deb`/`.rpm`, Scoop, winget, and Docker.
- [The dashboard](operator-guide/dashboard.md) for SSH tunnels, TLS proxies, sessions, and step-up confirmation.
