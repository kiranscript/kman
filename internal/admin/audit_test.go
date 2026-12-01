package admin_test

import (
	"slices"
	"strconv"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// auditFixture is an install whose log holds, after the owner token's own
// entry, entries 2 to 7: three tokens that alice and bob create and revoke.
func auditFixture(t *testing.T) *install {
	t.Helper()
	in := newInstall(t)
	for i, actor := range []string{"alice", "bob", "alice"} {
		name := "t" + strconv.Itoa(i)
		if _, err := in.svc.CreateAdminToken(as(actor), admin.CreateAdminTokenRequest{Name: name}); err != nil {
			t.Fatal(err)
		}
		if _, err := in.svc.RevokeAdminToken(as(actor), admin.AdminTokenName{Name: name}); err != nil {
			t.Fatal(err)
		}
	}
	return in
}

func TestAuditPagesBackToOlderEntriesAndNarrowsByActorAndAction(t *testing.T) {
	in := auditFixture(t)
	for _, c := range []struct {
		name string
		q    admin.AuditQuery
		want []int64
		more bool
	}{
		{"older than an entry", admin.AuditQuery{Before: 5, Limit: 2}, []int64{3, 4}, true},
		{"the oldest page", admin.AuditQuery{Before: 3, Limit: 2}, []int64{1, 2}, false},
		{"older than the first", admin.AuditQuery{Before: 1}, nil, false},
		{"latest says nothing more", admin.AuditQuery{Latest: true, Before: 5, Limit: 2}, []int64{3, 4}, true},
		{"one actor", admin.AuditQuery{Actor: "alice"}, []int64{2, 3, 6, 7}, false},
		{"one action", admin.AuditQuery{Action: "admin_token.revoke"}, []int64{3, 5, 7}, false},
		{"both", admin.AuditQuery{Actor: "alice", Action: "admin_token.revoke"}, []int64{3, 7}, false},
		{"the newest of one actor", admin.AuditQuery{Actor: "alice", Latest: true, Limit: 3}, []int64{3, 6, 7}, true},
		{"older ones of one actor", admin.AuditQuery{Actor: "alice", Before: 6, Limit: 3}, []int64{2, 3}, false},
		{"after, narrowed", admin.AuditQuery{After: 3, Actor: "alice", Limit: 1}, []int64{6}, true},
		{"nobody", admin.AuditQuery{Actor: "carol"}, nil, false},
		// An actor is matched whole, and a pattern is only text.
		{"not a pattern", admin.AuditQuery{Actor: "%"}, nil, false},
	} {
		page, err := in.svc.Audit(as("owner"), c.q)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		var got []int64
		for _, e := range page.Entries {
			got = append(got, e.ID)
		}
		if !slices.Equal(got, c.want) || page.More != c.more {
			t.Errorf("%s: entries %v (more %v), want %v (more %v)", c.name, got, page.More, c.want, c.more)
		}
	}
	for name, q := range map[string]admin.AuditQuery{
		"before with after": {Before: 5, After: 1}, "a negative before": {Before: -1},
	} {
		if _, err := in.svc.Audit(as("owner"), q); code(err) != admin.CodeInvalid {
			t.Errorf("%s: %v, want invalid", name, err)
		}
	}
}

func TestAuditNamesListsWhoAndWhatTheLogHolds(t *testing.T) {
	in := auditFixture(t)
	names, err := in.svc.AuditNames(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"alice", "bob", "system:init"}; !slices.Equal(names.Actors, want) {
		t.Errorf("actors = %v, want %v", names.Actors, want)
	}
	if want := []string{"admin_token.create", "admin_token.revoke"}; !slices.Equal(names.Actions, want) {
		t.Errorf("actions = %v, want %v", names.Actions, want)
	}
	if _, err := in.svc.AuditNames(t.Context()); code(err) != admin.CodeUnauthorized {
		t.Errorf("without a caller: %v", err)
	}
}
