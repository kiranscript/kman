package cli_test

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

func TestACanaryWithNoNameIsCalledByWhereItWasPlanted(t *testing.T) {
	in := withOpenAI(t)
	in.now = func() time.Time { return t0 }
	var c admin.CreatedCanary
	in.kmanJSON(t, &c, "canary", "create", "--planted", "the wiki")
	id := c.Canary.ID
	in.detect(t, id, "canary", store.SeverityCritical, store.Evidence{Country: "DE"})
	if err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{{Time: t0, Kind: "blocked", KeyID: id, Status: 401, BlockedCode: "invalid_key"}})
	}); err != nil {
		t.Fatal(err)
	}
	called := "the wiki (" + id + ")"
	for _, args := range [][]string{{"incidents"}, {"incident", "show", "1"}, {"events"}} {
		if out := in.kman(t, args...); !strings.Contains(out, called) {
			t.Errorf("kman %s lacks %q:\n%s", strings.Join(args, " "), called, out)
		}
	}
	for _, args := range [][]string{{"canary", "reset", id}, {"canary", "update", id, "--planted", "the old wiki"}} {
		if out := in.kman(t, args...); !strings.Contains(out, "anary planted at the") || !strings.Contains(out, "("+id+")") {
			t.Errorf("kman %s:\n%s", strings.Join(args, " "), out)
		}
	}
}
