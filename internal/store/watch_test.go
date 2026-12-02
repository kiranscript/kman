package store_test

import (
	"context"
	"errors"
	"testing"

	"github.com/kiranscript/kman/internal/store"
)

func TestAWatcherHearsOfCommittedChangesOnly(t *testing.T) {
	s := open(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	changed := s.Watch(ctx)
	heard := func() bool {
		select {
		case <-changed:
			return true
		default:
			return false
		}
	}
	add := func(name string, end error) {
		t.Helper()
		err := s.Do(t.Context(), func(tx *store.Tx) error {
			if _, err := tx.CreateUpstream(openai(name)); err != nil {
				return err
			}
			return end
		})
		if !errors.Is(err, end) {
			t.Fatal(err)
		}
	}
	do(t, s, func(tx *store.Tx) error { _, err := tx.Upstreams(); return err })
	if heard() {
		t.Error("a read was heard as a change")
	}
	boom := errors.New("boom")
	add("rolled-back", boom)
	if heard() {
		t.Error("a rolled-back change was heard")
	}
	// Changes nobody has taken are joined into one, and never hold up a writer.
	add("first", nil)
	add("second", nil)
	if !heard() {
		t.Error("a change was not heard")
	}
	if heard() {
		t.Error("two changes waiting were not joined")
	}
	// A watcher that has left is told nothing more.
	cancel()
	add("third", nil)
	if heard() {
		t.Error("a watcher that left was told")
	}
}
