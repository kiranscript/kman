package store

import (
	"context"
	"fmt"
	"math/rand/v2"
	"reflect"
	"testing"
	"time"
)

// seedCallers stores events of two keys over nine days, in batches, that show
// every kind, missing clients, countries and ASNs, and a time on or beside each
// hour edge, and returns the key whose callers are compared.
func seedCallers(t *testing.T, s *Store) string {
	t.Helper()
	rng := rand.New(rand.NewPCG(7, 8))
	var rows []EventRow
	for i := range 3000 {
		e := EventRow{Time: testNow.Add(-time.Duration(rng.Int64N(int64(9 * 24 * time.Hour)))), Kind: []string{"request", "request", "blocked", "session"}[rng.IntN(4)],
			KeyID: []string{"kkkk1111", "kkkk1111", "kkkk2222"}[rng.IntN(3)], Status: 200}
		if i%7 != 0 {
			e.Client = fmt.Sprint("client/", rng.IntN(4))
		}
		if i%5 != 0 {
			e.Country, e.ASN = fmt.Sprint("C", rng.IntN(3)), int64(64500+rng.IntN(3))
		}
		if i%11 == 0 {
			e.Time = e.Time.Truncate(time.Hour) // on an hour edge
		}
		if i%13 == 0 {
			e.Time = e.Time.Truncate(time.Hour).Add(-time.Millisecond) // just before one
		}
		e.ClientIP = fmt.Sprint("198.51.100.", rng.IntN(250)+1)
		rows = append(rows, e)
	}
	rows = append(rows, EventRow{Time: testNow, Kind: "blocked", ClientIP: "203.0.113.1", Status: 401}) // no key
	ctx := context.Background()
	for len(rows) > 0 {
		n := min(len(rows), 400)
		if err := s.Do(ctx, func(tx *Tx) error { return tx.AddEvents(rows[:n]) }); err != nil {
			t.Fatal(err)
		}
		rows = rows[n:]
	}
	return "kkkk1111"
}

// sameCallers fails unless KeyCallers shows what grouping the events does, for
// windows that start on and beside an hour edge, mid-hour, and outside the events.
func sameCallers(t *testing.T, s *Store, key, when string) {
	t.Helper()
	for _, since := range []time.Time{testNow.Add(-7 * 24 * time.Hour), testNow.Add(-7*24*time.Hour + 17*time.Minute + 123*time.Millisecond),
		testNow.Add(-3 * time.Hour).Truncate(time.Hour), testNow.Add(-3 * time.Hour).Truncate(time.Hour).Add(-time.Millisecond),
		testNow.Add(-30 * 24 * time.Hour), testNow.Add(time.Hour),
		testNow.Add(-2 * 24 * time.Hour).Truncate(24 * time.Hour), testNow.Add(-2 * 24 * time.Hour).Truncate(24 * time.Hour).Add(-time.Millisecond),
		testNow.Add(-2 * 24 * time.Hour).Truncate(24 * time.Hour).Add(5*time.Hour + time.Second)} {
		for _, limit := range []int{3, 50} {
			err := s.Do(context.Background(), func(tx *Tx) error {
				got, gotTotal, err := tx.KeyCallers(key, since, false, limit)
				if err != nil {
					return err
				}
				want, wantTotal, err := tx.callersFromEvents(key, since, false, limit)
				if err != nil {
					return err
				}
				if !reflect.DeepEqual(got, want) || gotTotal != wantTotal {
					t.Errorf("%s, since %v, limit %d: callers\n%+v (total %d)\nwant\n%+v (total %d)", when, since.Format(time.RFC3339Nano), limit, got, gotTotal, want, wantTotal)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestKeyCallersFromTheCallerBucketsEqualGroupingTheEvents(t *testing.T) {
	s := openTest(t, t.TempDir())
	key := seedCallers(t, s)
	sameCallers(t, s, key, "as stored")
	sameCallers(t, s, "kkkk2222", "as stored, other key")
	sameCallers(t, s, "nokey", "no such key")

	// A prune on and inside an hour leaves what the events left.
	for _, before := range []time.Time{testNow.Add(-6 * 24 * time.Hour).Truncate(24 * time.Hour), testNow.Add(-5 * 24 * time.Hour).Truncate(time.Hour), testNow.Add(-4*24*time.Hour + 20*time.Minute)} {
		if err := s.Do(context.Background(), func(tx *Tx) error { _, err := tx.PruneEvents(before); return err }); err != nil {
			t.Fatal(err)
		}
		sameCallers(t, s, key, "after a prune before "+before.Format(time.RFC3339))
	}
	// And events stored after it are added to hours that were rebuilt.
	if err := s.Do(context.Background(), func(tx *Tx) error {
		return tx.AddEvents([]EventRow{{Time: testNow.Add(-4*24*time.Hour + 30*time.Minute), Kind: "request", KeyID: key, Client: "late/1", Status: 200}})
	}); err != nil {
		t.Fatal(err)
	}
	sameCallers(t, s, key, "after a prune and a new event")
}

func TestMigration0003FillsTheCallerBucketsFromTheEventsAlreadyStored(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	old, err := open(ctx, Options{Dir: dir, Now: testNow}, migrations[:2])
	if err != nil {
		t.Fatal(err)
	}
	// AddEvents at schema 2 has no caller_buckets to add to: write the events as v0.3 did.
	rng := rand.New(rand.NewPCG(3, 4))
	for i := range 500 {
		if _, err := old.db.ExecContext(ctx, `INSERT INTO events (ts, key_id, kind, client, country, asn, status) VALUES (?, 'kkkk1111', ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, 0), 200)`,
			toMilli(testNow.Add(-time.Duration(rng.Int64N(int64(9*24*time.Hour))))), []string{"request", "blocked", "session"}[i%3],
			[]string{"", "a/1", "b/2"}[rng.IntN(3)], []string{"", "DE", "SG"}[rng.IntN(3)], []int{0, 3320, 3321}[rng.IntN(3)]); err != nil {
			t.Fatal(err)
		}
	}
	const key = "kkkk1111"
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	s := openTest(t, dir)
	sameCallers(t, s, key, "after the migration")
}

// A request that names a key without its secret is recorded in the key's events,
// but it is nobody who called the key: however many programs and addresses one
// key id is sent from, the callers and clients of the key stay those that used it.
func TestRefusalsWithoutTheSecretAreNotTheKeysCallers(t *testing.T) {
	s := openTest(t, t.TempDir())
	ctx := context.Background()
	const key = "kkkk1111"
	rows := []EventRow{{Time: testNow.Add(-2 * time.Hour), Kind: "request", KeyID: key, Client: "real/1", Country: "DE", ASN: 3320, ClientIP: "198.51.100.1", Status: 200}}
	for i := range 80 { // one id, rotating programs and addresses, newer than the real caller
		rows = append(rows, EventRow{Time: testNow.Add(-time.Duration(i) * time.Minute), Kind: "blocked", KeyID: key, Unproven: true,
			Client: fmt.Sprint("fake/", i), Country: "XX", ASN: 64500, ClientIP: fmt.Sprint("203.0.113.", i+1), BlockedCode: "invalid_key", Status: 401})
	}
	if err := s.Do(ctx, func(tx *Tx) error { return tx.AddEvents(rows) }); err != nil {
		t.Fatal(err)
	}
	since := testNow.Add(-7 * 24 * time.Hour)
	for _, byAddress := range []bool{false, true} {
		err := s.Do(ctx, func(tx *Tx) error {
			got, total, err := tx.KeyCallers(key, since, byAddress, 50)
			if err != nil {
				return err
			}
			if total != 1 || len(got) != 1 || got[0].Client != "real/1" || got[0].Blocked != 0 {
				t.Errorf("byAddress %v: callers = %+v (total %d), want only real/1", byAddress, got, total)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	err := s.Do(ctx, func(tx *Tx) error {
		got, total, err := tx.KeyClients(key, 50)
		if err != nil {
			return err
		}
		if total != 1 || len(got) != 1 || got[0].IP != "198.51.100.1" {
			t.Errorf("clients = %+v (total %d), want only 198.51.100.1", got, total)
		}
		events, err := tx.ListEvents(EventFilter{KeyID: key}, 200)
		if err != nil {
			return err
		}
		if len(events) != 81 {
			t.Errorf("%d events, want all 81 recorded", len(events))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sameCallers(t, s, key, "with refusals without the secret")
}
