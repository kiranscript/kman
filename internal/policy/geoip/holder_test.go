package geoip_test

import (
	"net/netip"
	"sync"
	"testing"

	"github.com/kiranscript/kman/internal/policy/geoip"
	"github.com/kiranscript/kman/internal/policy/geoip/geoiptest"
)

func TestHolderSwapsAtomicallyAndClosesOldReadersSafely(t *testing.T) {
	dir := t.TempDir()
	c1 := geoiptest.Write(t, dir, "c1.mmdb", "DBIP-Country-Lite", geoiptest.Range{Network: "203.0.113.0/24", Country: "US"})
	a1 := geoiptest.Write(t, dir, "a1.mmdb", "DBIP-ASN-Lite", geoiptest.Range{Network: "203.0.113.0/24", ASN: 64500, ASOrg: "First Net"})
	db1, err := geoip.Open(c1, a1)
	if err != nil {
		t.Fatal(err)
	}

	c2 := geoiptest.Write(t, dir, "c2.mmdb", "DBIP-Country-Lite", geoiptest.Range{Network: "203.0.113.0/24", Country: "DE"})
	a2 := geoiptest.Write(t, dir, "a2.mmdb", "DBIP-ASN-Lite", geoiptest.Range{Network: "203.0.113.0/24", ASN: 64501, ASOrg: "Second Net"})
	db2, err := geoip.Open(c2, a2)
	if err != nil {
		t.Fatal(err)
	}

	h := geoip.NewHolder(nil)
	t.Cleanup(func() { _ = h.Close() })

	if h.HasCountries() || h.HasASNs() {
		t.Fatal("empty holder reported loaded databases")
	}
	if got := h.Lookup(addr("203.0.113.9")); got != (geoip.Info{}) {
		t.Fatalf("empty holder Lookup = %+v, want zero", got)
	}

	if err := h.Swap(db1); err != nil {
		t.Fatalf("Swap(db1): %v", err)
	}
	if !h.HasCountries() || !h.HasASNs() {
		t.Fatal("holder did not report loaded country and ASN databases after Swap(db1)")
	}
	if got, want := h.Lookup(addr("203.0.113.9")), (geoip.Info{Country: "US", ASN: 64500, ASOrg: "First Net"}); got != want {
		t.Fatalf("Lookup after Swap(db1) = %+v, want %+v", got, want)
	}

	// Concurrent readers must stay race-free across Swap and Close.
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					info := h.Lookup(addr("203.0.113.9"))
					_ = h.HasCountries()
					_ = h.HasASNs()
					if info.Country != "" && info.Country != "US" && info.Country != "DE" {
						t.Errorf("unexpected lookup info during swap: %+v", info)
						return
					}
				}
			}
		}()
	}

	if err := h.Swap(db2); err != nil {
		t.Fatalf("Swap(db2): %v", err)
	}
	if got, want := h.Lookup(addr("203.0.113.9")), (geoip.Info{Country: "DE", ASN: 64501, ASOrg: "Second Net"}); got != want {
		t.Fatalf("Lookup after Swap(db2) = %+v, want %+v", got, want)
	}

	close(stop)
	wg.Wait()

	if err := h.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if h.HasCountries() || h.HasASNs() {
		t.Fatal("closed holder reported loaded databases")
	}
	if got := h.Lookup(netip.MustParseAddr("203.0.113.9")); got != (geoip.Info{}) {
		t.Fatalf("Lookup after Close = %+v, want zero", got)
	}
}
