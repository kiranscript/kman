package geoip

import (
	"net/netip"
	"sync"
	"sync/atomic"
)

type holderSlot struct {
	mu sync.RWMutex
	db *DB
}

// Holder holds an active *DB that can be hot-swapped atomically while
// concurrent lookups run. Replaced readers are closed only once all in-flight
// lookups on that generation have returned.
type Holder struct {
	swapMu sync.Mutex
	cur    atomic.Pointer[holderSlot]
}

// NewHolder returns a Holder initialized with initial, which may be nil.
func NewHolder(initial *DB) *Holder {
	h := &Holder{}
	if initial != nil {
		h.cur.Store(&holderSlot{db: initial})
	}
	return h
}

// Lookup returns what the active database says of a, or the zero Info when none
// is loaded.
func (h *Holder) Lookup(a netip.Addr) Info {
	if h == nil {
		return Info{}
	}
	s := h.cur.Load()
	if s == nil {
		return Info{}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.db.Lookup(a)
}

// HasCountries reports whether the active database holds a country database.
func (h *Holder) HasCountries() bool {
	if h == nil {
		return false
	}
	s := h.cur.Load()
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.db.HasCountries()
}

// HasASNs reports whether the active database holds an ASN database.
func (h *Holder) HasASNs() bool {
	if h == nil {
		return false
	}
	s := h.cur.Load()
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.db.HasASNs()
}

// Swap atomically switches the active database to next (which may be nil) and
// closes the previous database once all concurrent readers on it finish.
func (h *Holder) Swap(next *DB) error {
	h.swapMu.Lock()
	defer h.swapMu.Unlock()
	var nextSlot *holderSlot
	if next != nil {
		nextSlot = &holderSlot{db: next}
	}
	old := h.cur.Swap(nextSlot)
	if old == nil {
		return nil
	}
	old.mu.Lock()
	oldDB := old.db
	old.db = nil
	old.mu.Unlock()
	return oldDB.Close()
}

// Close swaps out the active database and closes it. Safe on a nil Holder.
func (h *Holder) Close() error {
	if h == nil {
		return nil
	}
	return h.Swap(nil)
}
