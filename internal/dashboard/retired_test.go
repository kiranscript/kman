package dashboard

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/store"
)

func oldSecretUsed() store.Evidence {
	return store.Evidence{Address: "198.51.100.9", Country: "FR", Client: "curl/8",
		Observed: "a secret rotated out on 2026-11-30", Detail: "the request was refused (invalid_key)"}
}

// The old secret is dead already, and the one the app holds is another: the page
// says so, and does not lead to rotating it away.
func TestARetiredSecretIncidentDoesNotLeadToRotatingAgain(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy)
	incident := d.fire(k.Key.ID, admin.RuleRetiredSecret, store.SeverityHigh, time.Minute, oldSecretUsed())
	path := incidentPath(incident.ID)
	o := d.operator()
	page := o.get(path).body
	checkReads(t, paneOf(page), "Retired secret used",
		"Someone used an old secret of this key: a secret rotated out on 2026-11-30.",
		"The request came from FR, from a program calling itself curl/8.",
		"The request was refused (invalid_key).")
	checkSteps(t, page,
		"Seen it: current", "Was this you?: ahead", "Contain it: skipped", "Replace the secret: skipped",
		"Did the real credential leak?: ahead", "Close it: ahead")
	checkReads(t, stepNamed(t, page, "Was this you?"), "still has the old secret", "Give it the new one")
	checkReads(t, stepNamed(t, page, "Contain it"), "kman already refuses the old secret", "Disable the key")
	checkReads(t, stepNamed(t, page, "Replace the secret"), "It has been replaced", "would end the secret your apps use now")
	if strings.Contains(page, "kman forwarded it") {
		t.Error("the page says the old secret's request was forwarded")
	}
	// There is nowhere to trust.
	confirm := o.get(path + "/this-was-me").body
	if strings.Contains(confirm, "Add for this key") {
		t.Error("this was me offers to trust where the old secret came from")
	}
}

// With another rule on the same incident, the key's secret in use may have
// leaked too, and the usual checklist stands.
func TestARetiredSecretBesideAnotherRuleKeepsTheUsualChecklist(t *testing.T) {
	d, o, k, path := leaked(t)
	d.fire(k.Key.ID, admin.RuleRetiredSecret, store.SeverityHigh, time.Minute, oldSecretUsed())
	checkSteps(t, o.get(path).body,
		"Seen it: current", "Was this you?: ahead", "Contain it: ahead", "Replace the secret: ahead",
		"Did the real credential leak?: ahead", "Close it: ahead")
}

// A key page shows refusals that came without the secret as what they are, and
// their program is not named as one of the key's.
func TestAKeyPageSaysWhichRefusalsCameWithoutTheSecret(t *testing.T) {
	d := serveDashboard(t)
	d.upstream("openai")
	k := d.key("web", "openai", safePolicy)
	var batch []events.Event
	for range 2 {
		batch = append(batch, events.Event{Time: time.Now(), KeyID: k.Key.ID, Kind: events.KindBlocked, Status: 401,
			BlockedCode: "invalid_key", Unproven: true, Country: "FR", Client: "intruder/9"})
	}
	batch = append(batch, events.Event{Time: time.Now(), KeyID: k.Key.ID, Kind: events.KindRequest, Status: 200, Country: "US", Client: "openai-python/1"})
	if err := events.SQLite(d.db, d.engine).AddEvents(t.Context(), batch); err != nil {
		t.Fatal(err)
	}
	o := d.operator()
	page := paneOf(o.get(keyPath(k.Key.ID)).body)
	checkReads(t, page, "2 without the secret", "intruder/9")
	shown := act(t, o, keyPath(k.Key.ID)+"/rotate").body
	_, programs, found := strings.Cut(readable(shown), "Programs seen using it ")
	if !found || !strings.HasPrefix(programs, "openai-python/1") || strings.HasPrefix(programs, "openai-python/1, intruder/9") {
		t.Errorf("the programs seen using the key read %.60q", programs)
	}
}
