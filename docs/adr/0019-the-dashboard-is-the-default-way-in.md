# The dashboard is the default way in

> **Superseded by [ADR 0023](0023-one-command-foreground-launch-to-dashboard.md).** Plain `kman` now auto-initializes, launches the server in the foreground (or attaches to a running local instance), and opens the dashboard directly without minting terminal login links.

kman's operators now mostly work in the browser, and the dashboard can add an upstream, make a key and add an alert channel. But plain `kman` ended in the terminal, every next step it named was a command to type there, and `kman dashboard` was one more thing to know about. This makes the browser where kman leads.

- **Plain `kman` opens the dashboard.** After its summary it does what `kman dashboard` does: it opens the browser, or prints the sign-in link where it cannot (under WSL, or with no desktop session). It goes to the page of the next step, or of the most urgent open incident.
- **Only at a terminal.** Standard input and output must both be one. Piped or redirected, as in a cron job or a script that reads what it says, it prints the summary and **never makes a sign-in link**. A script that runs it with the terminal's own input and output counts as a terminal, and passes `--no-open`.
- **Only with a dashboard to go to.** An install that is not set up, not running, not signed in to, or serving no dashboard gets the summary alone, as before.
- **`kman --no-open` shows the summary alone.** It is a flag and not a setting: there is nothing to store, and a shell alias makes it stick.
- **The next step is taken in the dashboard**, and the summary keeps the terminal's command on the line under it. `kman init` names `kman dashboard` straight after `kman serve`.
- **`kman tui` is listed apart** in `kman --help`, as another way in, read-only. Nothing about it changes. Whether to keep it and `tui/` both stays open ([ADR 0009](0009-the-tui-is-a-separate-thin-client.md)).

Nothing here changes what may be done where: every change is still a command ([ADR 0004](0004-one-mutation-path-nothing-dashboard-only.md)), and signing in is still the single-use link of [ADR 0016](0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md).

## What it costs

- **Looking at the status now writes to the audit log.** Each plain `kman` at a terminal makes a login link, audited as `dashboard.login_link`, whether or not anyone opens it.
- **A link can land in scrollback** where kman prints it instead of opening a browser. It works once, for 60 seconds, as one from `kman dashboard` does.

## Considered options

- **Only name `kman dashboard` as the next step, and open nothing.** Rejected. It is the same extra step, and the terminal stays the place an operator ends up.
- **A setting that turns the opening off.** Not built, for the reason `--no-open` is a flag.
- **Remove `kman tui`.** Not done. It costs little where it is, and removing it takes something from whoever uses it over SSH.
