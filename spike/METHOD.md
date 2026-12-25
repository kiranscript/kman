# Spike method (#299)

Written and committed before any measurement. Limits come from the gate table in #297.
Changing one is the owner's decision, made on #297. This branch is throwaway and is never merged.

## What is compared

- **Go**: this branch's `cmd/kman`, built with `CGO_ENABLED=0 -trimpath`, unmodified.
- **Node**: the spike, bundled and built as a single-file executable, never run from source.
  Fast mode is the default. Safe mode adds `--node-options=--jitless`.
- Both open a copy of the same data directory, which Go created: same upstream, keys, caps and
  about 400,000 seeded events. One listens at a time.

## Load

- The upstream is a mock over **TLS** in several processes. Each stream is an OpenAI chat stream
  of 100 events, one every 20 ms, ending in a usage event. Each event carries the monotonic time
  it was written.
- The load generator runs in several processes. N concurrent streams means N clients that each
  start a new stream when the last one ends. Request bodies are about 4 KB. Every key has a cap,
  so every request goes through reservation and settlement.
- **Chunk delay**: time from the mock writing an event to the client reading it.
- **First byte**: time from the client sending a request to the first body byte, less nothing:
  the mock's own delay is the same for both builds.
- The busy condition adds, for the whole run, a loop of full backups and two loops of the heaviest
  dashboard reads (usage, clients, callers, events, policy preview) on the control side.

## Rounds and the number judged

- Each round runs Go then Node, or Node then Go, alternating. Each run discards a warm-up of 3 s.
- At least 5 rounds per condition. The number judged is the **median over rounds of
  (Node p99 − Go p99)**, for chunk delay and for first byte. **Both must be at most 5 ms.**
  Every round is reported, and so is the worst one.
- Any response that is not a complete 200 makes the run void, and is reported.
- Direct runs, with no proxy, show what the test itself adds.

Fixed before the first run: 3 mock processes, 4 load processes; the measured window is 10 s at 256
streams and 20 s at 32 (fewer streams give fewer first bytes); 5 rounds. A fresh copy of the
install for every run. Short trial runs of the harness are not results.

## Conditions with a limit

| Mode | Streams | Busy | Limit |
|---|---|---|---|
| fast | 256 | no | 5 ms |
| fast | 256 | yes | 5 ms |
| safe | 32 | no | 5 ms |
| safe | 32 | yes | 5 ms |

Without a limit: safe at 256, memory, CPU, requests per second, start time, and both builds
against direct (published targets: p50 under 1 ms, p99 under 5 ms at 256 concurrent).

## Other checks

- **Prices**: Go's own usage reader, price table and meter record the charge for every transcript
  and for a generated set over every model in the price table. The Node modules must match
  exactly. The built executable then replays every metered transcript, and its saved spend must
  equal the Go executable's.
- **Cap**: many parallel requests on one capped key, to the built executable. The number the
  mock receives, times the reservation, must not pass the cap.
- **Revoke**: under load, a request sent the moment a revoke is answered must be refused, for
  every one of at least 200 keys.
- **Platforms**: CI builds and starts the executable on six targets and in a minimal container.
- **Hardening**: the secret file is a FIFO, so the process stops at the moment it asks for the
  secret. Its core limit and `/proc` ownership are inspected from outside at that moment.
- **Packaged unit**: the repository's unit with only the changes the port needs, under real
  systemd in CI, with `DynamicUser` and an encrypted credential.
- **No outside programs**: from inside the unit, a program and a library are written to every
  writable folder, then run and loaded.
- **Injection**: `NODE_OPTIONS` with a preload, and `SIGUSR1`, against the built executable.

## Added after attempt 2, before the runs it describes

Attempt 1 (results/attempt-1.txt) passed fast idle and failed fast busy. The build then changed:
database threads run at a lower priority, and backups keep one thread. Attempt 2 ran every condition
on the new build (results/attempt-2.txt). All four medians are within the limit, but in fast busy two
rounds of five were far over it.

So fast busy gets 10 more rounds on the same build, with nothing else running. They are judged
together with attempt 2's five: the median over all 15 rounds must be at most 5 ms for both numbers.
The number of rounds over the limit is reported beside it. No round is left out, and there are no
more runs after this one.

## After the verdict: exploratory, not part of the gate

Written before running. The verdict stands whatever these show: fast busy failed. They are only to
inform the owner's decision on #297, five rounds each on the same build:

- fast, 128 streams, busy as before;
- fast, 256 streams, "paced": a backup every 5 s, and two loops that each rest 2 s between full
  sets of dashboard reads, so that Go and Node are asked for about as much.

## Fast mode's limit is now 128 streams (owner's decision, 2026-12-25)

Written before running. The owner lowered fast mode's limit in #297 from 256 to 128 concurrent streams
after the 256-stream busy condition failed. The 5 ms limits, the load, the busy condition and the judged
number do not change, and neither does the build (`b912203b698f`), so every other check still stands.

- fast, 128 streams, idle: 10 rounds;
- fast, 128 streams, busy: 10 rounds.

Ten rounds, not five, because five were too few to settle the busy condition at 256. Only these rounds
are judged: the five exploratory ones at 128 are what the decision was based on, so they don't count.
The median over the 10 rounds must be at most 5 ms for both numbers, in both conditions. Every round and
the number over the limit are reported. There is one run of each, and no more after it.
