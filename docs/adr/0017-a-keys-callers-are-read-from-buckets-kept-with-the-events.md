# A key's callers are read from buckets kept with the events

A key's page says who called it in the last 7 days: each client, country and AS, with requests, refusals and first and last seen. It grouped every event of the week, so a key with 200,000 requests took about 330 ms to render on the build machine, over the 100 ms bar for a page (#153, #175). The time grew with the requests of the busiest key.

- **`caller_buckets` is a table derived from `events`, kept in the same transaction.** One row per key, bucket, client, country and ASN, with the counts and the first and last time. `AddEvents` adds to it, `PruneEvents` trims it, and migration 0003 fills it from the events already stored. Events stay the source: nothing reads the table that could not be rebuilt from them.
- **Two bucket sizes make a sliding window cheap and exact.** A bucket is an hour or a day. A 7-day window starts at any time, so it is read as the whole days from the first midnight in it, the hours from the first hour in it to that midnight, and the events of the partial hour before that. That is about a week of days, under a day of hours and an hour of events, whatever the traffic. Hours alone were 168 buckets of every caller, which was still about 170 ms for a key with hundreds of distinct callers.
- **A prune groups the bucket it cuts again.** The buckets that began before the cut are deleted, and the one that holds it is rebuilt from the events left, so the page never shows an event that was pruned (a key's callers "from the events kept" is unchanged).
- **No client address in the buckets.** An address would make a row for nearly every event of a busy key. With `expose_client_addresses` on, the page still groups the events and is as slow as before for a very busy key. That is a deliberate limit: addresses are opt-in (ADR 0010) and the default page is the one that must be fast.
- **The result is the same as grouping the events.** A test seeds events across hours and days, with missing clients, countries and ASNs, all three kinds and times on and beside every edge, and compares `KeyCallers` with the old grouping for windows on and off those edges, before and after a prune, and after the migration.

## Considered options

- **A cache of the grouping, invalidated by new events.** Rejected. A busy key is the one that always has new events, so the cache would be cold when it matters, and its invalidation would be a second place that has to know what makes the answer change.
- **A covering index on `events`.** Rejected. It halved the time and left it in proportion to the requests, and it costs every write to the largest table.
- **One row per key, caller and hour only.** Rejected for the reason above: too many rows for a key with many callers.
- **A new schema in 0002.** Not possible: 0002 is in a tagged release, so the table is migration 0003. SPEC §14's one migration per milestone gives way to this one; the M4 session columns come after it.

## Consequences

- Every event batch writes two more rows per distinct caller in it. A batch is already one transaction with usage and places.
- Anything that writes `events` without `AddEvents` leaves the buckets short. Only tests do, and they write the buckets too.
- A later change to what makes a caller (a new column in the grouping) needs a migration that rebuilds the buckets.
