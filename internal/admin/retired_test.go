package admin_test

import (
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/registry"
)

// retiredEntry is what the request path holds of a rotated-out secret.
func (in *install) retiredEntry(t *testing.T, keyID string, secret admin.Secret) (registry.RetiredSecret, bool) {
	t.Helper()
	route, ok := in.reg.Lookup(keyID)
	if !ok {
		t.Fatalf("the registry has no key %s", keyID)
	}
	h := hashOfSecret(t, string(secret))
	for _, s := range route.Key.Retired {
		if s.Hash == h {
			return s, true
		}
	}
	return registry.RetiredSecret{}, false
}

// The request path is told which secrets a key has retired, when each was
// replaced and for how long its hash is kept, so that it can say that one was
// used. A secret in its grace is one that will be retired when the grace ends.
func TestTheRequestPathIsToldOfTheRetiredSecrets(t *testing.T) {
	const kept = 30 * 24 * time.Hour
	in, created := rotatable(t)
	id, first := created.Key.ID, created.Secret
	if _, ok := in.retiredEntry(t, id, first); ok {
		t.Error("a key's only secret is published as retired")
	}

	in.now = in.now.Add(hour)
	rotatedFirst := in.now
	second := in.rotate(t, id, 2*hour).Secret
	got, ok := in.retiredEntry(t, id, first)
	if want := (registry.RetiredSecret{Hash: got.Hash, ReplacedAt: rotatedFirst, From: rotatedFirst.Add(2 * hour), Until: rotatedFirst.Add(2*hour + kept)}); !ok ||
		!got.ReplacedAt.Equal(want.ReplacedAt) || !got.From.Equal(want.From) || !got.Until.Equal(want.Until) {
		t.Errorf("a secret in its grace: %+v %v, want %+v", got, ok, want)
	}
	if _, ok := in.retiredEntry(t, id, second); ok {
		t.Error("the current secret is published as retired")
	}

	// A rotation inside the grace retires both older secrets at once, and each
	// keeps the time of the rotation that replaced it.
	in.now = in.now.Add(hour)
	rotatedSecond := in.now
	in.rotate(t, id, 0)
	for _, c := range []struct {
		what     string
		secret   admin.Secret
		replaced time.Time
	}{{"the first", first, rotatedFirst}, {"the second", second, rotatedSecond}} {
		got, ok := in.retiredEntry(t, id, c.secret)
		if !ok || !got.ReplacedAt.Equal(c.replaced) || !got.From.Equal(rotatedSecond) || !got.Until.Equal(rotatedSecond.Add(kept)) {
			t.Errorf("%s secret: %+v %v, want replaced %v and retired from %v", c.what, got, ok, c.replaced, rotatedSecond)
		}
		if in.works(t, id, c.secret) {
			t.Errorf("%s secret works", c.what)
		}
	}
}
