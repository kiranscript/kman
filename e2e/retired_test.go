package e2e_test

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// E2E detection (#220): after a rotation, the old secret is refused like any bad
// key, the refusal is the key's, and an incident opens for it.
func TestARotatedOutSecretUsedAgainOpensAnIncident(t *testing.T) {
	t.Parallel()
	p := behindKman(t, "generic-json-thrice")
	id := p.h.showKey(t, "my-app").ID
	old := p.secret
	p.wantThing(old, "the secret before the rotation")

	answer := func(secret string) string {
		resp, body := p.thingWith(secret)
		wantError(t, resp, body, http.StatusUnauthorized, "invalid_key")
		return body
	}
	notAKey := answer("kmn_not-a-key")

	p.rotate()
	if got := answer(old); got != notAKey {
		t.Errorf("the old secret is answered %s, and what is no key %s", got, notAKey)
	}

	deadline := time.Now().Add(20 * time.Second)
	var incidents string
	for !strings.Contains(incidents, "retired") {
		if time.Now().After(deadline) {
			t.Fatalf("no incident for the old secret:\n%s\n%s", incidents, p.s.logs.String())
		}
		time.Sleep(200 * time.Millisecond)
		incidents, _ = p.h.mustRun(t, "incidents", "--open")
	}
	if !strings.Contains(incidents, "my-app") || !strings.Contains(incidents, "high") {
		t.Errorf("incidents:\n%s", incidents)
	}
	events, _ := p.h.mustRun(t, "events", "--key", "my-app")
	if !strings.Contains(events, "invalid_key") {
		t.Errorf("the refusal is not the key's:\n%s", events)
	}
}
