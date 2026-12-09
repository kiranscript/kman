package cli_test

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
)

// nextOf is what incident show prints from Next: on.
func nextOf(t *testing.T, out string) string {
	t.Helper()
	i := strings.Index(out, "Next:\n")
	if i < 0 {
		t.Fatalf("no Next: in\n%s", out)
	}
	return out[i:]
}

func TestIncidentShowPrintsACanarysChecklistAsNumberedSteps(t *testing.T) {
	in := withOpenAI(t)
	in.withDashboard(t)
	in.now = func() time.Time { return t0 }
	var c admin.CreatedCanary
	in.kmanJSON(t, &c, "canary", "create", "--planted", "the deploy repo's .env")
	in.detect(t, c.Canary.ID, "canary", store.SeverityCritical, store.Evidence{})

	want := "Next:\n" +
		"  1. kman incident ack 1\n" +
		"  2. Find who could read: the deploy repo's .env. Replace every other secret kept there.\n" +
		"  3. kman incident resolve 1 --as confirmed\n" +
		"  Or open it: kman dashboard --next /ui/incidents/1\n"
	if got := nextOf(t, in.kman(t, "incident", "show", "1")); got != want {
		t.Errorf("got\n%s\nwant\n%s", got, want)
	}

	// What is done is not offered again.
	in.kman(t, "incident", "ack", "1")
	want = strings.Replace(want, "  1. kman incident ack 1\n", "  [x] Acknowledged by owner\n", 1)
	want = strings.Replace(want, "  2. Find", "  1. Find", 1)
	want = strings.Replace(want, "  3. kman", "  2. kman", 1)
	if got := nextOf(t, in.kman(t, "incident", "show", "1")); got != want {
		t.Errorf("after acknowledging, got\n%s\nwant\n%s", got, want)
	}
}

func TestIncidentShowWithNoDashboardDoesNotOfferOne(t *testing.T) {
	in := withOpenAI(t)
	var c admin.CreatedCanary
	in.kmanJSON(t, &c, "canary", "create", "--planted", "the wiki")
	in.detect(t, c.Canary.ID, "canary", store.SeverityCritical, store.Evidence{})
	if got := nextOf(t, in.kman(t, "incident", "show", "1")); strings.Contains(got, "dashboard") {
		t.Errorf("this server serves no dashboard:\n%s", got)
	}
}

func TestIncidentShowPrintsAKeysChecklistWithItsCommands(t *testing.T) {
	in, k := withIncident(t)
	out := in.kman(t, "incident", "show", "1")
	next := nextOf(t, out)
	for _, want := range []string{
		"  1. kman incident ack 1\n",
		"  2. If this was you: kman incident this-was-me 1\n",
		"  3. To stop the key now: kman key disable " + k.ID + " --incident 1\n",
		"  4. To replace the secret: kman key rotate " + k.ID + " --incident 1; to end the key: kman key revoke " + k.ID + " --incident 1\n",
		"  5. If the real credential leaked: kman credential compromise openai --incident 1\n",
		"  6. kman incident resolve 1 --as confirmed\n",
	} {
		if !strings.Contains(next, want) {
			t.Errorf("Next lacks %q:\n%s", want, next)
		}
	}
	if strings.Index(out, "Timeline:") > strings.Index(out, "Next:") {
		t.Errorf("the steps come after the timeline:\n%s", out)
	}

	// Disabling the key is a step done: ticked, and not offered again.
	in.kman(t, "key", "disable", k.ID, "--incident", "1")
	next = nextOf(t, in.kman(t, "incident", "show", "1"))
	if strings.Contains(next, "key disable") || !strings.Contains(next, "  [x] Contained: the key is disabled\n") {
		t.Errorf("the key is disabled already:\n%s", next)
	}
}

// A secret kman refuses already is not answered by stopping or replacing it.
func TestIncidentShowForAnOldSecretDoesNotAdviseRotating(t *testing.T) {
	in, k := withIncident(t)
	in.kman(t, "incident", "resolve", "1")
	in.detect(t, k.ID, admin.RuleRetiredSecret, store.SeverityHigh, store.Evidence{})
	next := nextOf(t, in.kman(t, "incident", "show", "2"))
	if strings.Contains(next, "key rotate") || strings.Contains(next, "key disable") {
		t.Errorf("an old secret is refused already:\n%s", next)
	}
}

// Once resolved, whether the real credential leaked is still to be answered.
func TestIncidentShowOfAResolvedIncidentKeepsTheCredentialQuestion(t *testing.T) {
	in, _ := withIncident(t)
	in.kman(t, "incident", "resolve", "1", "--as", "confirmed")
	want := "Next:\n  [x] Was this you? No, resolved as confirmed\n  [x] Closed\n  1. If the real credential leaked: kman credential compromise openai --incident 1\n"
	if got := nextOf(t, in.kman(t, "incident", "show", "1")); got != want {
		t.Errorf("got\n%s\nwant\n%s", got, want)
	}
}
