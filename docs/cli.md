# CLI reference

Generated from the help each command prints; do not edit by hand. Regenerate it with
`go test ./cmd/kman -run CLIReferenceIsCurrent -update`. CI fails when it is stale.

Running `kman` on its own initializes an install if needed, starts the server in the foreground, and opens the web dashboard (or opens the dashboard of an already-running local server). `kman --no-open` leaves the browser closed. Operational configuration and incident response live in the browser dashboard and the `/admin/v1` API.

| Command | What it does |
|---|---|
| [`kman serve`](#kman-serve) | run the proxy and the dashboard |
| [`kman service`](#kman-service) | install, uninstall, start, stop or inspect kman as an OS background service |
| [`kman healthcheck`](#kman-healthcheck) | ask a running kman whether it can serve requests; exits 0 when ready, for a container HEALTHCHECK or a monitor |
| [`kman reset-password`](#kman-reset-password) | mint a one-time browser link to reset the operator password |
| [`kman demo`](#kman-demo) | try kman on a throwaway install with a mock upstream and fake data, which a week of traffic has already filled with leaks to answer |
| [`kman keygen`](#kman-keygen) | print a new master key and store nothing |
| [`kman version`](#kman-version) | print the version, the commit and the build date; --check asks GitHub for a newer release |

## `kman serve`

Run the proxy and the dashboard.

```
usage: kman serve [--config-dir dir] [--allow-debug]
Run the proxy and the dashboard.
  -allow-debug
    	skip the process hardening that keeps the master key out of core dumps and debuggers
  -config-dir string
    	the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\kman on Windows)
```

## `kman service`

Install, uninstall, start, stop or inspect kman as an OS background service.

### `kman service install`

```
usage: kman service install [--config-dir dir] [--name kman] [--system] [--allow-debug]
  -allow-debug
    	pass --allow-debug to kman serve
  -config-dir string
    	the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\kman on Windows)
  -name string
    	service or task name (default "kman")
  -system
    	manage a system-wide service (systemd system unit, LaunchDaemon, or Windows Service) instead of a user service
```

### `kman service uninstall`

```
usage: kman service uninstall [--config-dir dir] [--name kman] [--system]
  -config-dir string
    	the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\kman on Windows)
  -name string
    	service or task name (default "kman")
  -system
    	manage a system-wide service (systemd system unit, LaunchDaemon, or Windows Service) instead of a user service
```

### `kman service start`

```
usage: kman service start [--config-dir dir] [--name kman] [--system]
  -config-dir string
    	the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\kman on Windows)
  -name string
    	service or task name (default "kman")
  -system
    	manage a system-wide service (systemd system unit, LaunchDaemon, or Windows Service) instead of a user service
```

### `kman service stop`

```
usage: kman service stop [--config-dir dir] [--name kman] [--system]
  -config-dir string
    	the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\kman on Windows)
  -name string
    	service or task name (default "kman")
  -system
    	manage a system-wide service (systemd system unit, LaunchDaemon, or Windows Service) instead of a user service
```

### `kman service status`

```
usage: kman service status [--config-dir dir] [--name kman] [--system]
  -config-dir string
    	the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\kman on Windows)
  -name string
    	service or task name (default "kman")
  -system
    	manage a system-wide service (systemd system unit, LaunchDaemon, or Windows Service) instead of a user service
```

## `kman healthcheck`

Ask a running kman whether it can serve requests; exits 0 when ready, for a container HEALTHCHECK or a monitor.

```
usage: kman healthcheck [--config-dir dir] [--url url] [--live]
Ask a running kman whether it can serve requests; exits 0 when ready, for a container HEALTHCHECK or a monitor.
  -config-dir string
    	the config directory whose kman.yaml names the proxy listener (default ~/.config/kman, or %APPDATA%\kman on Windows)
  -live
    	ask only whether the process answers (/kman/healthz), not whether it can serve (/kman/readyz)
  -url string
    	the URL to ask instead, such as http://127.0.0.1:8080/kman/readyz
```

## `kman reset-password`

Mint a one-time browser link to reset the operator password.

```
usage: kman reset-password [--config-dir dir] [--allow-debug]
Mint a one-time browser link to reset the operator password.
  -allow-debug
    	skip the process hardening that keeps the master key out of core dumps and debuggers
  -config-dir string
    	the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\kman on Windows)
```

## `kman demo`

Try kman on a throwaway install with a mock upstream and fake data, which a week of traffic has already filled with leaks to answer.

```
usage: kman demo [flags]
  -config-dir string
    	refused: the demo makes an install of its own
  -no-open
    	print the dashboard URL instead of opening a browser
  -print-link
    	print the dashboard link and SSH tunnel commands instead of opening a browser
```

## `kman keygen`

Print a new master key and store nothing.

```
usage: kman keygen
```

## `kman version`

Print the version, the commit and the build date; --check asks GitHub for a newer release.

```
usage: kman version [--check] [--json]

Prints the version, the commit and the build date. With --check it also asks the GitHub releases API for the latest release, once: the only time this command uses the network. kman never checks by itself unless update_check is enabled in Dashboard Settings or via PATCH /admin/v1/settings.
  -check
    	ask GitHub whether a newer release exists
  -json
    	print JSON
```
