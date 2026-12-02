package cli_test

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// tableLine is the line of a table that starts with first, its columns one space
// apart.
func tableLine(out, first string) string {
	for _, line := range strings.Split(out, "\n") {
		if strings.HasPrefix(line, first) {
			return strings.Join(strings.Fields(line), " ")
		}
	}
	return ""
}

const seedPlace = `INSERT INTO baseline_places (key_id, kind, value, label, first_seen, last_seen, count, blocked) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`

func TestKeyListAndShowSayWhenAndWhereAKeyWasLastSeen(t *testing.T) {
	in := withOpenAI(t)
	var created, idle admin.CreatedKey
	in.kmanJSON(t, &created, "key", "create", "my-app", "--upstream", "openai")
	in.kmanJSON(t, &idle, "key", "create", "idle", "--upstream", "openai")
	id, at := created.Key.ID, t0.Add(-time.Hour).UnixMilli()
	in.sqlExec(t, seedPlace, id, "client", "curl/8", nil, at, at, 1, 0)
	in.sqlExec(t, seedPlace, id, "country", "DE", nil, at, at, 1, 0)
	in.sqlExec(t, seedPlace, id, "asn", "3320", "Deutsche Telekom\x1b[31m AG", at, at, 1, 0)

	out := in.kman(t, "key", "list")
	if head := tableLine(out, "ID"); head != "ID NAME UPSTREAM STATUS EXPIRES LAST SEEN FROM TAGS" {
		t.Errorf("the head: %q", head)
	}
	if line := tableLine(out, id); !strings.Contains(line, "2026-11-04T11:00Z DE, AS3320, curl/8") {
		t.Errorf("the used key: %q\n%s", line, out)
	}
	if line := tableLine(out, idle.Key.ID); !strings.HasSuffix(line, " never -") {
		t.Errorf("the unused key: %q", line)
	}
	shown := in.kman(t, "key", "show", "my-app")
	if line := tableLine(shown, "last seen:"); line != "last seen: 2026-11-04T11:00Z from DE, AS3320 Deutsche Telekom [31m AG, curl/8" {
		t.Errorf("key show: %q\n%s", line, shown)
	}
	if line := tableLine(in.kman(t, "key", "show", "idle"), "last seen:"); line != "last seen: never" {
		t.Errorf("key show of an unused key: %q", line)
	}
}

func TestKeyShowSaysWhereTheMonthIsHeading(t *testing.T) {
	in := withOpenAI(t)
	in.withSpend(t, func(string, string) admin.KeySpend {
		return admin.KeySpend{Today: admin.SpendPeriod{Period: "2026-11-04"}, Month: admin.SpendPeriod{Period: "2026-11", CostMicro: 5_000_000}}
	})
	var created admin.CreatedKey
	in.kmanJSON(t, &created, "key", "create", "my-app", "--upstream", "openai")
	in.sqlExec(t, `INSERT INTO spend_daily (key_id, day, cost_micro, estimated_micro, requests, unmetered_requests) VALUES (?, '2026-11-03', 7000000, 0, 1, 0)`, created.Key.ID)
	shown := in.kman(t, "key", "show", "my-app")
	// $5 so far, and the last 7 days' average of $1 for each of the 26 days left.
	if line := tableLine(shown, "month on course for:"); line != "month on course for: $31" {
		t.Errorf("key show: %q\n%s", line, shown)
	}
	if line := tableLine(shown, "warns at:"); line != "warns at: 50%, 80%, 100%" {
		t.Errorf("key show: %q", line)
	}
}

func TestKeyPlacesFlagsKnownSources(t *testing.T) {
	in := withOpenAI(t)
	var created admin.CreatedKey
	in.kmanJSON(t, &created, "key", "create", "my-app", "--upstream", "openai")
	in.sqlExec(t, seedPlace, created.Key.ID, "country", "DE", nil, t0.UnixMilli(), t0.UnixMilli(), 1, 0)
	in.kman(t, "known-source", "add", "country", "DE", "--label", "home")
	out := in.kman(t, "key", "places", "my-app")
	if head := tableLine(out, "KIND"); head != "KIND VALUE LABEL FIRST SEEN LAST SEEN FORWARDED REFUSED KNOWN AS" {
		t.Errorf("the head: %q", head)
	}
	if line := tableLine(out, "country"); !strings.HasSuffix(line, " 1 0 home") {
		t.Errorf("the known country: %q", line)
	}
}

func TestKeyCallersListsWhoCalledAKey(t *testing.T) {
	in := withOpenAI(t)
	var created admin.CreatedKey
	in.kmanJSON(t, &created, "key", "create", "my-app", "--upstream", "openai")
	id := created.Key.ID
	if out := in.kman(t, "key", "callers", "my-app"); !strings.Contains(out, "No request in the last 7 days") {
		t.Errorf("an unused key: %s", out)
	}
	in.sawKey(t, id, "203.0.113.7", "request", time.Now().Add(-time.Hour).UnixMilli(), 10)
	in.sawKey(t, id, "203.0.113.7", "blocked", time.Now().Add(-time.Minute).UnixMilli(), 0)
	in.kman(t, "known-source", "add", "country", "DE", "--label", "home")
	out := in.kman(t, "key", "callers", id)
	if head := tableLine(out, "CLIENT"); head != "CLIENT COUNTRY ASN REQUESTS REFUSED LAST SEEN FIRST SEEN KNOWN AS" {
		t.Errorf("the head: %q\n%s", head, out)
	}
	if line := tableLine(out, "-"); !strings.Contains(line, "DE AS3320 1 1") || !strings.HasSuffix(line, "home") {
		t.Errorf("the caller: %q\n%s", line, out)
	}
	if strings.Contains(out, "203.0.113.7") || !strings.Contains(out, "kman settings set expose_client_addresses true") {
		t.Errorf("with client addresses off:\n%s", out)
	}
	in.kman(t, "settings", "set", "expose_client_addresses", "true")
	if out := in.kman(t, "key", "callers", id); !strings.Contains(out, "203.0.113.7") || tableLine(out, "ADDRESS") == "" {
		t.Errorf("with them on:\n%s", out)
	}
	var got admin.KeyCallers
	in.kmanJSON(t, &got, "key", "callers", id)
	if got.KeyID != id || got.Total != 1 {
		t.Errorf("--json = %+v", got)
	}
}

func TestKeyRotationsListsWhoRotatedAKey(t *testing.T) {
	in := withOpenAI(t)
	var created admin.CreatedKey
	in.kmanJSON(t, &created, "key", "create", "my-app", "--upstream", "openai")
	if out := in.kman(t, "key", "rotations", "my-app"); !strings.Contains(out, "has never been rotated") {
		t.Errorf("a key never rotated: %s", out)
	}
	in.kman(t, "key", "rotate", "my-app", "--grace", "24h")
	out := in.kman(t, "key", "rotations", "my-app")
	if head := tableLine(out, "ROTATED"); head != "ROTATED BY GRACE OLD SECRET WORKS UNTIL HASH KEPT UNTIL INCIDENT" {
		t.Errorf("the head: %q\n%s", head, out)
	}
	if line := tableLine(out, "2026"); !strings.Contains(line, " owner 1d ") {
		t.Errorf("the rotation: %q\n%s", line, out)
	}
}

func TestUpstreamShowSaysTheBaseURLForApps(t *testing.T) {
	in := withOpenAI(t)
	out := in.kman(t, "upstream", "show", "openai")
	if line := tableLine(out, "base url:"); line != "base url: http://127.0.0.1:8080/v1" {
		t.Errorf("upstream show:\n%s", out)
	}
}
