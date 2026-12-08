# The dashboard adds, tests and removes alert channels

[ADR 0016](0016-the-dashboard-signs-in-on-its-own-host-name-and-its-sessions-end-when-kman-stops.md) kept alert channels out of the dashboard: a session should not be able to say where kman reports, or stop it reporting. A beginner walkthrough ([#208](https://github.com/kiranscript/kman/issues/208), [#218](https://github.com/kiranscript/kman/issues/218)) found that an install made by the quickstart detects a leak and tells nobody, and that the browser, which is where most operators now work, could not fix it. This decision changes that part of ADR 0016.

- **The dashboard may call `ListChannels`, `AddChannel`, `TestChannel` and `RemoveChannel`.** The page is under Needs attention (`/ui/alerts`); the rail keeps five items. There is still no route to admin tokens, login links, settings, price overrides, backup or prune.
- **An address goes one way.** It is typed without echo into the confirmation that adds the channel, as a provider's key is, sealed, and never put in a page again, a refused one included. The form is taken only from the page's own script. A webhook's signing secret is shown once, in the only modal. There is no editing a channel: no page, and no command, changes where an existing one sends.
- **Each action is confirmed and shows its command.** Removing a channel also needs its name typed, as revoking a key does.
- **A change of channels is high.** `alert_channel.create` and `alert_channel.delete` were medium. A channel that takes only high and critical must hear that another was added or removed.
- **A removed channel is told first.** Its own `alert_channel.delete` alert is queued after it is gone, so removing the only channel would silence kman without a word leaving the machine. `RemoveChannel`, from the CLI and the admin API too, sends the channel one last alert naming who removes it and from where, whatever its minimum severity, waiting at most 5 seconds; a channel that does not answer is removed all the same.

## What a stolen session can now do

Beyond what [the threat model](../../THREAT-MODEL.md#a-stolen-session) already lists:

- **Add a channel of its own, and read what kman reports** from then on: key names and ids, incident evidence with client addresses (which the session cannot see in the dashboard while `expose_client_addresses` is off), where canaries are planted, who changed what from where, and spend warnings. **It outlives the session**: rotating the admin token ends the session and leaves the channel.
- **Remove channels, so that nobody is told.** The removal is audited, alerts the others, and says goodbye to the one removed.
- **Make kman send requests:** a test alert to a channel at once, as often as it likes (tests are not audited), and, by adding a channel first, to any `https` address or any `http` port of kman's own machine, learning how it answered. The body is kman's own, no redirect is followed, and the response's body is not shown.

## Considered options

- **Ask for the admin token again to change channels.** Rejected. It would be the one action that does, and it teaches an operator to type an admin token into a page that asks, which ADR 0016 avoids.
- **Add in the browser, remove only from a terminal.** Rejected. It leaves a thief the addition, which is what leaks, and takes from the operator the way to undo one.
- **Show the command and let the dashboard change nothing.** This was ADR 0016. It left the browser's operator with alerts off.
- **A setting that turns channel management off in the dashboard.** Not built. `dashboard: false` turns the dashboard off.
