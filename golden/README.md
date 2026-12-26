# Recorded results

The Go code's exact answers for the calculations with too many cases to test
through a running kman: tokens, policy decisions, GeoIP lookups, prices, usage reading,
charges, the calling client and detection. The TypeScript code must give the same ones.
`go test ./golden` computes every answer again and fails when one differs from its
file, so CI's `go test ./...` keeps the files true. It also fails on a file that
nothing checks, and on text that looks like a key.

When a change to the Go code is meant to change an answer, rewrite the files and
read the diff, which has one case on a line:

```sh
go test ./golden -run Recorded -update
```

Don't edit the files by hand. To add a case, add its input to the test for its topic.

## The price table is a pinned copy

`data/price-table.json` is a copy of `internal/pricing/table.json`, taken at
7ac418a. Every price here is worked out from the copy, so the weekly price refresh
changes nothing in this folder and doesn't turn the check red. Nothing updates the
copy, and it needs no updating to stay useful. To take a new one, for instance when
the table gets a new kind of rate, copy the file over it and run the command above.
Its sources and their licences are in `internal/pricing/NOTICE`.

## How values are written

Each file is an object of named lists. Each item of a list is a case: its inputs, and
`want`, the answer. `name` says what the case is about; names repeat.

| In the tables below | Means |
| --- | --- |
| Int | An integer as a decimal string, such as `"9007199254740993"`, because it may pass 2^53. It fits in a signed 64-bit integer. Read it with `BigInt`. |
| number | A JSON number, always a safe integer. |
| Text | A string or bytes, in one of the four forms below. |
| Refusal | `{"error": Text}`: the input is refused with this message. `"go_json_error": true` says part of the message is the wording of Go's JSON decoder, so a test can tell those from the messages kman wrote. |
| time | RFC 3339, in UTC. |

Where a value can be null, its table says what null means.

A Text is one of:

- a string;
- `{"base64": string}`: bytes that are not valid UTF-8;
- `{"repeat": string, "times": number}`: the string that many times, for long inputs;
- a list of Texts, joined with nothing between. Text shaped like a key is always cut up
  this way, so that no secret scanner reports these files.

```ts
type Text = string | { base64: string } | { repeat: string; times: number } | Text[];

function bytes(t: Text): Buffer {
  if (typeof t === "string") return Buffer.from(t);
  if (Array.isArray(t)) return Buffer.concat(t.map(bytes));
  return "base64" in t ? Buffer.from(t.base64, "base64") : Buffer.from(t.repeat.repeat(t.times));
}
```

Compare a wanted Text by its bytes, not by its form.

The keys and tokens are made from patterns, such as 32 bytes counting up from 0, and
open nothing.

## tokens.json

| List | Case |
| --- | --- |
| `scan_pattern` | One string: the regular expression that finds virtual and child keys in text. |
| `mint` | `kind` is `virtual key`, `child key` or `admin token`; `id` the key ID, empty for an admin token; `bits` the 32 secret bytes in hex. `want` is the token, a Text, or a Refusal for a bad ID. |
| `parse` | `text` is a Text. `want` is `{kind, id, sha256}`, where `id` is left out for an admin token and `sha256` is what kman stores, in hex: the SHA-256 of the token's secret, which is the 43 characters before its last 6. Or a Refusal. |
| `key_shaped` | `text` is a Text; `want` a boolean: whether it starts as a virtual or child key does, so that it can be told from a provider's key. |
| `scan` | `text` is a Text; `want` a list of Texts: everything `scan_pattern` finds in it, in order. |
| `key_ids` | `bytes` is what the random source gives, in hex. `want` is the key ID made from it: bytes that would favour some letters are passed over. |

## policy.json

| List | Case |
| --- | --- |
| `normalize` | `policy` is a policy as someone wrote it, a Text. `want` is a Refusal, or what is stored and what it means: `version` (number), `normalized` (Text, compared byte for byte), `requires_metering` (boolean), `learning_period_ns` (Int, or null when the policy sets none) and `rules_off` (list of rule names). |
| `compile` | A stored policy, read for enforcing: `version` (number) and `policy` (Text). `refused` is a Refusal, or null when it could be read. `want` is there either way, because a policy that can't be read still enforces, by refusing: `rpm_limit` (number, 0 for none), `daily_cap_micro` and `monthly_cap_micro` (Int, 0 for none), and the booleans `requires_metering`, `needs_model`, `address_locked` and `country_locked`. |
| `periods` | `text` is a period such as `3d`, a Text. `want` is `{ns, format}`: its length as an Int, and the period as kman writes it back; or a Refusal. |
| `path_rules` | `rule` is a Text. `want` is null for a good rule, or a Refusal. |
| `decisions` | Whether a request may go out: `policy_version` (number) and `policy` (Text); `upstream_paths`, the upstream's list of path rules, or null when it has none; `method`; `path` (Text); `model` (Text, or null when none could be read). `want` is `allow` or the refusal's code. A policy that can't be read is a case too. |
| `origins` | Whether an address may use the key: `policy_version` and `policy` as above; `address`, empty when kman has none; `country`, empty when no database says. `want` is `allow` or the refusal's code. |
| `model_of` | `body` is a request body, a Text. `want` is the model that the policy is checked against, a Text, or null when no single model is sure. |

## geoip.json

What kman reads from a GeoIP database, given as its country database and its ASN
database at once.

| List | Case |
| --- | --- |
| `written` | Databases in the shapes that MaxMind and DB-IP publish, for each size of record and both IP versions. |
| `records`, `metadata`, `trees` | Databases put together by hand, most of them broken in one place: in the record of every address, in the file's metadata, or in the search tree. |

`database` is the file, a Text. `refused` says that kman doesn't open it, and `lookups` is
then null. Otherwise each lookup is an `address` and what is known of it, `want`:
`country`, `asn` (number) and `as_org` (Text), which are empty and 0 when nothing is.

## pricing.json

Money is in microdollars, and rates are microdollars per million tokens.

| List | Case |
| --- | --- |
| `tables` | The price tables that the other lists refer to by `name`. Each has `table`, the table's JSON object, or `file`, its file in this folder; then `overrides`, a list to apply on top. An override has `upstream_id` (left out: for the whole install), `model`, `max_output` and the rates `input`, `output`, `cached`, `cache_write`, `cache_write_1h`, `audio_input`, `audio_output` and `audio_cached`, all Int. An optional rate that is left out is not the same as one of `"0"`. |
| `parse` | `text` is a price table's file, a Text. `want` is null when it is taken, or a Refusal. |
| `override_sets` | `overrides` (as above) put on the table named `table`. `want` is null when they are taken, or a Refusal. |
| `resolve` | Which entry prices `model`, for `upstream_id` and `preset`, in the table named `table`. `want` is null when none does, or `origin` (`upstream override`, `install override`, `preset` or `global`) and the entry's `input`, `output` and `max_output` (Int). |
| `estimates` | What to reserve for `request`. `want` is null for a model with no price, or `{micro, input_tokens, output_tokens, service_tier}`: the amount and token counts as Int, and the tier it was priced at. |
| `costs` | What `usage` costs. `want` is null when it can't be priced, or `micro` (Int), `model` (the one charged for), `service_tier` (the one charged at) and `reported` (whether the provider's own figure was taken). |
| `ages` | `age_ns` (Int) and `stale` (boolean) of a table made at `generated_at`, asked at `now`. |

In `request` and `usage`, a field that is zero, false or empty is left out:

- `request`: `upstream_id`, `preset`, `model` and `service_tier` are strings;
  `multiplier_ppm`, `request_bytes`, `max_tokens` and `duration_ns` are Int.
- `usage`: `upstream_id`, `preset`, `model`, `requested_model` and `service_tier` are
  strings; `multiplier_ppm`, `input_tokens`, `output_tokens`, `cached_tokens`,
  `cache_write_tokens`, `cache_write_1h_tokens`, `audio_input_tokens`,
  `audio_output_tokens`, `audio_cached_tokens`, `duration_ns`, `text_inputs` and
  `reported_micro` are Int; `reported_cost` is a boolean; `tools` is a list of
  `{name, calls}`, where `calls` is an Int.

`multiplier_ppm` is the upstream's price multiplier in millionths; 0 is ×1, as 1,000,000
is. `duration_ns` is voice session time and `text_inputs` its text messages. Input tokens
leave out the cached, cache-write and audio ones, which are counted apart. An amount too
large for a signed 64-bit integer is held at the largest one, 9223372036854775807.

## pricing-rows.json

One list, `rows`: every row of the pinned table on every tier it has, at sizes that need
rounding, and again on each side of each point where its price changes with length.
`preset` and `model` name the row; `preset` is empty for the global list. `request` and
`usage` are as in pricing.json, to be completed with the row's `preset` and `model` and,
for each item of `tiers`, its `service_tier`. Each item then wants `estimate_micro` and
`cost_micro` (Int), and `charged_as`, the tier the cost is charged at: empty for a tier
the row doesn't have.

## usage.json

`profile` is `openai`, `anthropic` or `generic` throughout.

| List | Case |
| --- | --- |
| `responses` | A response as it arrived: `headers`, each name with its list of values, and `chunks`, a list of Texts in order. `want` is the usage read from it, or null when kman doesn't read such a response at all. |
| `requests` | `body` is a request body, a Text. `want` has `metered` (boolean: it names one model, so it can be priced), `model` (Text), `max_tokens` (Int) and `service_tier` (Text). |
| `free_routes` | `want` says whether `path` is a route that costs nothing. |
| `prepared` | A request as it is sent on: `path`, `body` (Text), and `inject_usage`, whether the upstream may be asked to report a stream's usage. `want` is the body sent, a Text compared byte for byte. `accept_encoding` is the Accept-Encoding header sent when the app sent `gzip, br`. |

A usage has `seen` (boolean: the response reported usage), `model` and `service_tier`
(Text), `tools`, `reported_cost`, `reported_micro` and the eight token counts, as in
pricing.json's `usage`. In a usage and in the `want` of `requests`, a field that is zero,
false or empty is left out, so `{}` is a response that was read and reported nothing.

The answer never depends on where a response is cut into chunks. The check reads each
one a byte at a time as well, and the TypeScript test should too.

The cases named `transcript …` are every exchange in `e2e/testdata/transcripts`.

## charges.json

One list, `exchanges`: a request and its response through all of the above, priced by the
pinned table. Each starts with a key that has spent nothing.

| Field | Means |
| --- | --- |
| `profile`, `preset`, `multiplier_ppm` (Int) | The upstream's. |
| `strict` (boolean), `daily_cap_micro` (Int, 0 for none) | The key's: strict refuses what can't be priced. |
| `path`, `request` (Text) | What the app asked. |
| `status` (number), `headers`, `chunks` | The response; status 0 is no response. |
| `broken` (boolean) | The response was broken off, by the upstream or the app. |

`want` has `asked`, the `want` of usage.json's `requests`; then `refused`, which is
`cap reached`, `unmetered` or `unknown price`, and left out when the request went ahead.
The rest is for one that did, and zero, null, false or empty for one refused:
`reserved_micro` (Int), held while it ran; `usage`, as in usage.json's `responses`;
`charged_micro` (Int); `estimated` (boolean: the charge is the reservation's estimate and
not from reported usage); `model` (Text), the model charged for, empty when the charge
wasn't worked out from its price; `unknown_cost` (boolean: the cost can't be known, so the
charge of 0 is not a cost of 0).

## clients.json

| List | Case |
| --- | --- |
| `clients` | `user_agent` is a User-Agent header, a Text. `want` is the client kman records, a string: `none` when the header is empty, and `unknown` when it names no product kman will keep. `is_client` (boolean) says whether that is a client a known source may name, which those two are not. |
| `is_client` | `text` is a Text; `want` a boolean: the same question for any text. |

## detections.json

| List | Case |
| --- | --- |
| `replays` | A script of events, and what detection made of them: see below. |
| `known_sources` | Whether an owner's known source covers what a rule found new. `sources` is a list of `{id, key, kind, value}`: `id` a number, `key` empty for the whole install's, `kind` `cidr`, `country`, `asn` or `client`. The event has `key`, `canary` (boolean: a canary key), `address`, `country`, `asn` (number) and `client`; `kind`, what was new in it, is `country`, `asn`, `network` or `client`. `want` is the `id` of the source that covers it, or null. |
| `networks` | `want` is the network that `address` is counted under, empty when it isn't an address. |

### Replays

`scenario` is one of `internal/detect/testdata/replay`, copied. To run it on an empty store:

1. Create `scenario.keys` in order, at `scenario.start`, with the IDs in `key_ids`. A key
   may be a `canary` and may have a `policy`, a string; without one its policy is `{}`.
2. Store `learning_period`, when there is one, as the install's learning period.
   It is a period as in policy.json's `periods`, and the setting is in seconds.
3. Create the `known_sources` in order. `key` names a key of the scenario; without one the
   source is the whole install's.
4. Take `scenario.steps` in order. Each writes one or more events, and the item of `steps`
   in the same place is what that made.

A step is one event, or has a `batch`: a list of events written together, in order. An
event has these fields, all but `key` and `at` optional:

| Field | Means |
| --- | --- |
| `at` | Its time after `start`: days, then hours, minutes and seconds, such as `8d`, `8d1m` or `191h59m`. An item of a batch without one takes the step's. |
| `key` | The name of a key of the scenario. |
| `kind` | `request` (the default), `blocked` or `session`. |
| `code` | The refusal's code, for `blocked`. |
| `ip`, `country`, `asn` (number), `as_org`, `client` | Where it came from, as already looked up. |
| `repeat` (number) | Write the event this many times, each in a batch of its own and a second after the last. `{i}` in `client` is the count, from 0. |

The status is 403 for `blocked` and otherwise 200. The clock detection sees is the time of
the latest event so far, the batch it is reading included.

What a step made:

- `detections`, in the order they were stored: `id`, `incident` (its incident's `id`),
  `key` (a key ID), `at` (time), `rule`, `severity`, and `evidence_json`, a string that is
  stored as it is, so compare it byte for byte.
- `alerts`, in the order they were queued: `change`, such as `opened`; `incident`, as it
  was at that moment; and `about_detection`, the `id` of the detection it tells of.

`incidents` is every incident after the last step, by `id`. An incident has `id`, `key`,
`state`, `severity`, `rules` (in the order they first fired), `detections` (how many),
`opened_at` and `last_fired_at` (times). All IDs here are numbers, counted from 1.
