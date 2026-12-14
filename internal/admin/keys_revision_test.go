package admin_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func (in *install) revision(t *testing.T, id string) string {
	t.Helper()
	k, err := in.svc.GetKey(as("owner"), admin.KeyRef{ID: id})
	if err != nil {
		t.Fatal(err)
	}
	if k.Revision == "" {
		t.Fatal("a read key has no revision")
	}
	return k.Revision
}

func TestAKeysRevisionChangesWithItsPolicyAndExpiryAndNothingElse(t *testing.T) {
	in, _ := withCredential(t)
	id := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key.ID
	first := in.revision(t, id)

	name, note, tags := "renamed", "a note", []string{"prod"}
	if _, err := in.svc.UpdateKey(as("ci"), admin.KeyUpdate{ID: id, Name: &name, Note: &note, Tags: &tags}); err != nil {
		t.Fatal(err)
	}
	if _, err := in.svc.DisableKey(as("ci"), admin.ContainKeyRequest{ID: id}); err != nil {
		t.Fatal(err)
	}
	if _, err := in.svc.RotateKey(as("ci"), admin.RotateKeyRequest{ID: id}); err != nil {
		t.Fatal(err)
	}
	if got := in.revision(t, id); got != first {
		t.Errorf("a new name, note, tags, state and secret changed the revision: %s to %s", first, got)
	}

	updated, err := in.svc.UpdateKey(as("ci"), admin.KeyUpdate{ID: id, Policy: json.RawMessage(`{"rpm_limit":5}`)})
	if err != nil {
		t.Fatal(err)
	}
	withPolicy := in.revision(t, id)
	if withPolicy == first || updated.Revision != withPolicy {
		t.Errorf("after a new policy: revision %s, was %s; the update answered %s", withPolicy, first, updated.Revision)
	}
	if _, err := in.svc.UpdateKey(as("ci"), admin.KeyUpdate{ID: id, TTLSeconds: seconds(3 * days)}); err != nil {
		t.Fatal(err)
	}
	if got := in.revision(t, id); got == withPolicy {
		t.Error("a new expiry left the revision as it was")
	}
	list, err := in.svc.ListKeys(as("owner"), admin.KeyQuery{})
	if err != nil || len(list.Keys) != 1 || list.Keys[0].Revision != in.revision(t, id) {
		t.Errorf("the list gives %+v, %v", list.Keys, err)
	}
}

func TestAnUpdateAtAnOldRevisionIsRefusedAndChangesNothing(t *testing.T) {
	in, _ := withCredential(t)
	id := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key.ID
	opened := in.revision(t, id)
	if _, err := in.svc.UpdateKey(as("ci"), admin.KeyUpdate{ID: id, Policy: json.RawMessage(`{"rpm_limit":5}`)}); err != nil {
		t.Fatal(err)
	}
	entries := len(in.latest(t, 100))

	for what, update := range map[string]admin.KeyUpdate{
		"a policy":            {Policy: json.RawMessage(`{"rpm_limit":9}`)},
		"an expiry":           {TTLSeconds: seconds(days)},
		"what would be a nop": {Policy: json.RawMessage(`{"rpm_limit":5}`)},
	} {
		update.ID, update.IfRevision = id, opened
		_, err := in.svc.UpdateKey(as("owner"), update)
		if code(err) != admin.CodeConflict || !strings.Contains(err.Error(), "GET /admin/v1/keys/"+id) {
			t.Errorf("%s at an old revision: %v", what, err)
		}
	}
	if got := len(in.latest(t, 100)); got != entries {
		t.Errorf("a refused update was recorded: %d entries, was %d", got, entries)
	}

	got, err := in.svc.UpdateKey(as("owner"), admin.KeyUpdate{ID: id, Policy: json.RawMessage(`{"rpm_limit":9}`), IfRevision: in.revision(t, id)})
	if err != nil || string(got.Policy) != `{"rpm_limit":9}` {
		t.Errorf("an update at the revision the key has: %s, %v", got.Policy, err)
	}
	for _, e := range in.latest(t, 100) {
		if strings.Contains(string(e.Before)+string(e.After), "revision") {
			t.Errorf("the audit log holds a revision: %s %s", e.Before, e.After)
		}
	}
}

func TestARevisionAloneIsNoChange(t *testing.T) {
	in, _ := withCredential(t)
	id := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key.ID
	_, err := in.svc.UpdateKey(as("owner"), admin.KeyUpdate{ID: id, IfRevision: in.revision(t, id)})
	if code(err) != admin.CodeInvalid {
		t.Errorf("= %v", err)
	}
}
