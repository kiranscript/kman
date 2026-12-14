package e2e_test

import (
	"net/http"
	"slices"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// E2E detection (#220): after a rotation, the old secret is refused like any bad
// key, the refusal is the key's, and an incident opens for it.
func TestARotatedOutSecretUsedAgainOpensAnIncident(t *testing.T) {
	t.Parallel()
	p := behindKmanAPI(t, "generic-json-thrice")
	api := p.admin()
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

	got := api.mustWaitIncidents(t, "no incident for the old secret", func(l []admin.Incident) bool {
		return slices.ContainsFunc(l, func(i admin.Incident) bool { return slices.Contains(i.Rules, "retired_secret") })
	})
	if !slices.ContainsFunc(got, func(i admin.Incident) bool {
		return slices.Contains(i.Rules, "retired_secret") && i.KeyName == "my-app" && i.Severity == "high"
	}) {
		t.Errorf("incidents = %+v, want high retired_secret incident on my-app", got)
	}
	events := api.mustListEvents(t, admin.EventQuery{Key: p.id()})
	if !slices.ContainsFunc(events.Events, func(e admin.Event) bool { return e.RefusalCode == "invalid_key" }) {
		t.Errorf("the refusal is not the key's: %+v", events.Events)
	}
}
