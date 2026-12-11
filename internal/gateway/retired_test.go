package gateway_test

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/gateway"
	"github.com/kiranscript/kman/internal/registry"
)

// answerTo is everything a caller learns from a refusal but the time of it.
func answerTo(s *stack, secret string) string {
	resp, body := s.send("GET", "/v1/models", "", withBearer(secret))
	resp.Header.Del("Date")
	var b strings.Builder
	b.WriteString(resp.Status + "\n")
	resp.Header.Write(&b)
	b.WriteString(body)
	return b.String()
}

// A key id is not a secret, so a request that names one with the wrong secret is
// recorded against the key and marked as having proved nothing. A rotated-out
// secret that is still remembered says when it was rotated out. Neither answer
// differs from the one for a key that does not exist.
func TestARefusedSecretIsAttributedToItsKeyAndAnsweredLikeAnyBadKey(t *testing.T) {
	w := watch(t, events.Options{})
	s := newStack(t, func(g *gateway.Options) { g.Events = w.bus })
	k, _ := newKey(t)
	oldHash, old := newKeyWithID(t, k.ID)
	forgottenHash, forgotten := newKeyWithID(t, k.ID)
	graceHash, grace := newKeyWithID(t, k.ID)
	_, garbage := newKeyWithID(t, k.ID)
	rotated := t0.Add(-time.Hour)
	k.Retired = []registry.RetiredSecret{
		{Hash: oldHash, ReplacedAt: rotated, From: rotated, Until: rotated.Add(720 * time.Hour)},
		{Hash: forgottenHash, ReplacedAt: t0.Add(-800 * time.Hour), From: t0.Add(-800 * time.Hour), Until: t0},
		{Hash: graceHash, ReplacedAt: rotated, From: t0.Add(time.Hour), Until: t0.Add(721 * time.Hour)},
	}
	s.publish(specOf(t, "http://127.0.0.1:1"), k)
	unknown, _ := newKey(t)
	_, stranger := newKeyWithID(t, unknown.ID)
	want := answerTo(s, stranger)
	if e := w.next(t); e.KeyID != "" || e.Unproven || !e.SecretRotatedAt.IsZero() {
		t.Errorf("a key that does not exist: event %+v, want no key", e)
	}

	for _, c := range []struct {
		what, secret string
		rotated      time.Time
	}{
		{"a wrong secret", garbage, time.Time{}},
		{"a rotated-out secret", old, rotated},
		{"a secret past the time its hash is kept", forgotten, time.Time{}},
		// Published as retired from a time to come, and not as a secret that works.
		{"a secret whose grace is not over", grace, time.Time{}},
	} {
		if got := answerTo(s, c.secret); got != want {
			t.Errorf("%s is answered\n%s\nand a key that does not exist\n%s", c.what, got, want)
		}
		e := w.next(t)
		if e.KeyID != k.ID || !e.Unproven || e.BlockedCode != "invalid_key" || e.Kind != events.KindBlocked || e.Priority || e.Canary || !e.SecretRotatedAt.Equal(c.rotated) {
			t.Errorf("%s: event %+v, want an unproven refusal of key %s, rotated out %v", c.what, e, k.ID, c.rotated)
		}
	}
}

// A canary's incident says that someone used it, so a request that holds only its
// id is not the canary's.
func TestAWrongSecretForACanaryIsNobodysEvent(t *testing.T) {
	w := watch(t, events.Options{})
	s := newStack(t, func(g *gateway.Options) { g.Events = w.bus })
	canary, _ := newKey(t)
	canary.CredentialID = ""
	s.publish(specOf(t, "http://127.0.0.1:1"), canary)
	_, garbage := newKeyWithID(t, canary.ID)
	s.send("GET", "/v1/models", "", http.Header{"Authorization": {"Bearer " + garbage}})
	if e := w.next(t); e.KeyID != "" || e.Canary || e.Priority || e.Unproven {
		t.Errorf("event %+v, want an event of no key", e)
	}
}
