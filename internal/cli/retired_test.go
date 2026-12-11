package cli_test

import (
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func TestKeyPlacesSaysHowManyRefusalsCameWithoutTheSecret(t *testing.T) {
	in := withOpenAI(t)
	var created admin.CreatedKey
	in.kmanJSON(t, &created, "key", "create", "my-app", "--upstream", "openai")
	seed := `INSERT INTO baseline_places (key_id, kind, value, label, first_seen, last_seen, count, blocked) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	in.sqlExec(t, seed, created.Key.ID, "client", "curl/8", nil, t0.UnixMilli(), t0.UnixMilli(), 0, 2)
	in.sqlExec(t, seed, created.Key.ID, "client", "\x01curl/8", nil, t0.UnixMilli(), t0.UnixMilli(), 0, 3)
	out := in.kman(t, "key", "places", "my-app")
	if !strings.Contains(out, "5 (3 without the secret)") || strings.Contains(out, "\x01") {
		t.Errorf("key places:\n%q", out)
	}
}
