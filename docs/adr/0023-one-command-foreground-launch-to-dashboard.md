# One-command foreground launch opens the dashboard directly

Supersedes [ADR 0019](0019-the-dashboard-is-the-default-way-in.md) (#247).

ADR 0019 made plain `kman` open the dashboard only after an operator had already run `kman init` and `kman serve`, and printed a status summary while minting an audited 60-second login link on every terminal run. That left multi-step terminal setup in the way of a first-time install and turned routine status checks into login-link audit entries.

- **Plain `kman` is a one-command foreground launcher.** When a local kman server is already running, running `kman` opens its dashboard URL directly in the default browser instead of failing with a port conflict. Otherwise, `kman` auto-initializes an uninitialized install, starts the proxy and dashboard server in the foreground, and opens the dashboard directly (to the one-time setup link on first boot or `/ui/` afterward, falling back to printing the URL over SSH, WSL, headless sessions, or `--no-open`).
- **Companion commands stay strictly installation, lifecycle, and recovery:**
  - `kman serve`: headless foreground daemon for Docker, systemd, launchd, and Windows services; auto-initializes on first start when an external master key is supplied and logs the one-time setup URL if no password is set.
  - `kman service <install|uninstall|start|stop|status>`: optional OS background-service registration for systemd (Linux), launchd (macOS), and Task Scheduler / Windows Service (Windows).
  - `kman reset-password`: host-only recovery command that mints a fresh one-time browser setup link.
  - `kman demo`: throwaway install with mock upstream and synthetic leaks opening the React dashboard directly.
  - `kman keygen` and `kman version`.
  - `kman healthcheck` (added by #285): a lifecycle probe that asks the proxy listener's `/kman/readyz` and exits 0 or 1, for the container `HEALTHCHECK` of an image that has no `curl`. It reads nothing but `kman.yaml` and changes nothing.

## Considered options

- **Keep `kman` as a status-summary client against an already-running `kman serve`.** Rejected: keeps separate `init`, `serve`, and browser-open steps for local operators.
- **Have plain `kman` daemonize automatically in the background.** Rejected: implicit background daemonization across Linux, macOS, and Windows hides startup failures and complicates stopping the proxy; operators who want continuous background execution opt into `kman service`.
- **Require explicit `kman init` before `kman serve` in containers and systemd units.** Rejected: auto-initializing when an external master key is available removes unnecessary bootstrap scripts in Docker, Kubernetes, and `.deb`/`.rpm` packages.

## Consequences

- Running `kman` no longer creates a `dashboard.login_link` audit entry or prints CLI status/next-step commands.
- The launcher requires a local running-instance probe so a second `kman` invocation opens the active dashboard cleanly instead of failing on address-in-use.
- Once an operator sets a password during onboarding, no command prints a reusable sign-in shortcut; lost-password recovery requires host access to run `kman reset-password`.
