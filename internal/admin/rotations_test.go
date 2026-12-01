package admin_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

func TestAKeysRotationsSayWhoRotatedItAndWhatBecameOfEachOldSecret(t *testing.T) {
	in, c := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	other := in.createKey(t, admin.CreateKeyRequest{Name: "other", Upstream: "openai"}).Key

	never, err := in.svc.KeyRotations(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil || never.Total != 0 || never.Rotations == nil || len(never.Rotations) != 0 {
		t.Fatalf("a key never rotated: %+v, %v", never, err)
	}

	rotate := func(at time.Time, who string, grace time.Duration) {
		t.Helper()
		in.now = at
		if _, err := in.svc.RotateKey(as(who), admin.RotateKeyRequest{ID: k.ID, GraceSeconds: int64(grace / time.Second)}); err != nil {
			t.Fatal(err)
		}
	}
	rotate(t0.Add(1*days), "owner", 7*days)
	rotate(t0.Add(2*days), "deployer", time.Hour) // ends the first old secret within its grace
	if _, err := in.svc.RotateKey(as("owner"), admin.RotateKeyRequest{ID: other.ID}); err != nil {
		t.Fatal(err)
	}
	// A compromise rotates the key too, at once.
	in.now = t0.Add(3 * days)
	if _, err := in.svc.CompromiseCredential(as("owner"), admin.CompromiseCredentialRequest{Ref: c.ID, Secret: "sk-replacement-0123456789abcdef"}); err != nil {
		t.Fatal(err)
	}

	got, err := in.svc.KeyRotations(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil {
		t.Fatal(err)
	}
	rotation := func(at time.Time, who string, grace time.Duration, until time.Time) admin.KeyRotation {
		return admin.KeyRotation{At: at, Actor: who, GraceSeconds: int64(grace / time.Second), OldSecretUntil: until, OldSecretKeptUntil: until.Add(30 * days)}
	}
	want := []admin.KeyRotation{
		rotation(t0.Add(3*days), "owner", 0, t0.Add(3*days)),
		rotation(t0.Add(2*days), "deployer", time.Hour, t0.Add(2*days+time.Hour)),
		rotation(t0.Add(1*days), "owner", 7*days, t0.Add(2*days)),
	}
	if got.KeyID != k.ID || got.Total != 3 || !reflect.DeepEqual(got.Rotations, want) {
		t.Errorf("rotations = %+v\nwant %+v", got.Rotations, want)
	}
}

func TestARevokedKeysOldSecretStopsWhenTheKeyDoes(t *testing.T) {
	in, _ := withCredential(t)
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	in.now = t0.Add(days)
	if _, err := in.svc.RotateKey(as("owner"), admin.RotateKeyRequest{ID: k.ID, GraceSeconds: int64(7 * days / time.Second)}); err != nil {
		t.Fatal(err)
	}
	in.now = t0.Add(2 * days)
	if _, err := in.svc.RevokeKey(as("owner"), admin.ContainKeyRequest{ID: k.ID}); err != nil {
		t.Fatal(err)
	}
	got, err := in.svc.KeyRotations(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil || len(got.Rotations) != 1 || !got.Rotations[0].OldSecretUntil.Equal(t0.Add(2*days)) {
		t.Errorf("rotations = %+v, %v; the old secret stopped with the revocation", got.Rotations, err)
	}
	if _, err := in.svc.KeyRotations(as("owner"), admin.KeyRef{ID: "nokey"}); code(err) != admin.CodeNotFound {
		t.Errorf("of no key: %v", err)
	}
}
