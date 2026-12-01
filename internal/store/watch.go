package store

import (
	"context"
	"database/sql"
	"sync"
)

// watchers are told that a transaction changed rows.
type watchers struct {
	mu  sync.Mutex
	set map[chan struct{}]struct{}
}

// Watch returns a channel that receives a value after a transaction of this
// store that changed rows has committed. It says only that something changed:
// a watcher reads again to learn what. Signals not yet taken are joined into
// one, so a writer never waits. Watching ends with ctx.
func (s *Store) Watch(ctx context.Context) <-chan struct{} {
	changed := make(chan struct{}, 1)
	w := &s.watchers
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.set == nil {
		w.set = map[chan struct{}]struct{}{}
	}
	w.set[changed] = struct{}{}
	context.AfterFunc(ctx, func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		delete(w.set, changed)
	})
	return changed
}

func (w *watchers) watching() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.set) > 0
}

func (w *watchers) tell() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for changed := range w.set {
		select {
		case changed <- struct{}{}:
		default:
		}
	}
}

// rowsChanged is how many rows the connection of tx has changed since it
// opened.
func rowsChanged(ctx context.Context, tx *sql.Tx) (n int64, err error) {
	err = tx.QueryRowContext(ctx, `SELECT total_changes()`).Scan(&n)
	return n, err
}
