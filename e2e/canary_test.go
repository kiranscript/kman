package e2e_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// count is how many of what the sink was sent hold every part.
func (k *sink) count(parts ...string) int {
	n := 0
	for _, r := range k.received() {
		ok := true
		for _, p := range parts {
			ok = ok && strings.Contains(r.body, p)
		}
		if ok {
			n++
		}
	}
	return n
}

// #87 end to end via /admin/v1: a canary is made, it answers like any bad key,
// its use alerts with where it was planted and where it came from (once, then a
// count), an ignored address does not fire it, and a reset arms it again.
func TestACanaryFiresAnAlertThatNamesItAndWhereItWasPlanted(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "")
	api := p.admin()
	hung, ok := newSink(t, 0), newSink(t, 200)
	api.mustAddWebhook(t, "hung", hung)
	api.mustAddWebhook(t, "pager", ok)

	created := api.mustCreateCanary(t, admin.CreateCanaryRequest{
		Name:    "decoy",
		Planted: "the deploy repo's .env",
		Format:  admin.FormatShell,
		Ignore:  []string{"127.0.0.1"},
	})
	if created.Secret == "" || created.Snippet != "export OPENAI_API_KEY="+string(created.Secret)+"\n" {
		t.Fatalf("CreateCanary returned %+v", created)
	}
	id := created.Canary.ID
	use := func() (*http.Response, string) {
		return sendThrough(t, p.s, "POST", "/v1/chat/completions", strings.NewReader("{}"), http.Header{"Authorization": {"Bearer " + string(created.Secret)}})
	}

	// The test's own address is on the ignore list: the canary answers like any
	// bad key and does not fire, but the use is still an event.
	resp, body := use()
	wantError(t, resp, body, 401, "invalid_key")
	if c := api.mustGetCanary(t, id); c.State != admin.CanaryArmed || c.Fires != 0 {
		t.Errorf("after an ignored use: %+v, want armed", c)
	}
	// Events are written in batches, every 5 s at most.
	deadline := time.Now().Add(15 * time.Second)
	for {
		events := api.mustListEvents(t, admin.EventQuery{Key: id, Kind: admin.EventRefused})
		if slices.ContainsFunc(events.Events, func(e admin.Event) bool { return e.RefusalCode == "invalid_key" }) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the ignored use left no event: %+v", events)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if n := ok.count(`"kind":"canary"`); n != 0 {
		t.Fatalf("an ignored address raised %d canary alerts", n)
	}

	// Without the ignore list the same address fires it, with another channel hung.
	api.mustUpdateCanary(t, admin.CanaryUpdate{ID: id, Ignore: &[]string{}})
	start := time.Now()
	resp, body = use()
	wantError(t, resp, body, 401, "invalid_key")
	got := ok.waitFor(t, `"kind":"canary"`, id, "decoy", "the deploy repo's .env", "127.0.0.1", "POST /admin/v1/canaries/"+id+"/reset")
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("the canary alert took %v with another channel hung, want under 5s", d)
	}
	var alert struct {
		Severity string
		Evidence []struct{ Label, Value string }
	}
	if err := json.Unmarshal([]byte(got.body), &alert); err != nil || alert.Severity != "critical" {
		t.Errorf("alert = %+v (%v):\n%s", alert, err, got.body)
	}
	labels := map[string]string{}
	for _, e := range alert.Evidence {
		labels[e.Label] = e.Value
	}
	for _, label := range []string{"Planted", "From", "Client", "Method"} {
		if labels[label] == "" {
			t.Errorf("the alert has no %s: %v", label, labels)
		}
	}
	if c := api.mustGetCanary(t, id); c.State != admin.CanaryFired || c.Fires != 1 {
		t.Errorf("after its use: %+v, want fired once", c)
	}
	list := api.mustListCanaries(t)
	if !slices.ContainsFunc(list.Canaries, func(c admin.Canary) bool {
		return c.ID == id && c.State == admin.CanaryFired && c.Planted == "the deploy repo's .env"
	}) {
		t.Errorf("ListCanaries = %+v, want fired canary planted at the deploy repo's .env", list)
	}
	listJSON, err := json.Marshal(list)
	if err != nil {
		t.Fatal(err)
	}
	// Neither the alert nor the lists give the secret away.
	secret := string(created.Secret)
	for _, text := range []string{got.body, string(listJSON)} {
		if strings.Contains(text, secret) || strings.Contains(text, secret[len(secret)-12:]) {
			t.Errorf("the secret shows again:\n%s", text)
		}
	}

	// While it is fired, more uses are counted and do not alert again at once.
	use()
	use()
	deadline = time.Now().Add(10 * time.Second)
	for api.mustGetCanary(t, id).Fires < 3 {
		if time.Now().After(deadline) {
			t.Fatalf("uses of a fired canary were not counted: %+v", api.mustGetCanary(t, id))
		}
		time.Sleep(25 * time.Millisecond)
	}
	if n := ok.count(`"kind":"canary"`); n != 1 {
		t.Errorf("%d canary alerts for three uses, want 1", n)
	}

	// A reset arms it again, and its next use alerts at once.
	api.mustResetCanary(t, id)
	if c := api.mustGetCanary(t, id); c.State != admin.CanaryArmed {
		t.Errorf("after a reset: %+v", c)
	}
	use()
	deadline = time.Now().Add(10 * time.Second)
	for ok.count(`"kind":"canary"`) < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("the use after a reset raised no alert; %d canary alerts", ok.count(`"kind":"canary"`))
		}
		time.Sleep(25 * time.Millisecond)
	}

	// A canary is not a key at risk, and not in the list of keys.
	keys, err := api.ListKeys(t.Context(), admin.KeyQuery{})
	if err != nil {
		t.Fatalf("ListKeys: %v", err)
	}
	if slices.ContainsFunc(keys.Keys, func(k admin.Key) bool { return k.Name == "decoy" || k.ID == id }) {
		t.Errorf("ListKeys shows the canary: %+v", keys.Keys)
	}
	exp, err := api.Exposure(t.Context())
	if err != nil {
		t.Fatalf("Exposure: %v", err)
	}
	if slices.ContainsFunc(exp.Findings, func(f admin.ExposureFinding) bool { return f.Name == "decoy" || f.KeyID == id }) {
		t.Errorf("Exposure counts the canary: %+v", exp.Findings)
	}
}
