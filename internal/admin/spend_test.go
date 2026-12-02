package admin_test

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/store"
)

// withSpend stands for the meter, which admin may not import: it answers for a
// key with what the composition root would make of the meter and the policy.
func (in *install) withSpend(t *testing.T) {
	t.Helper()
	in.spend = func(keyID, policy string) admin.KeySpend {
		cap := int64(0)
		if strings.Contains(policy, "5000000") {
			cap = 5_000_000
		}
		return admin.KeySpend{
			Today: admin.SpendPeriod{Period: "2026-11-04", CostMicro: 1_500_000, EstimatedMicro: 100, Requests: 3, UnmeteredRequests: 1, CapMicro: cap},
			Month: admin.SpendPeriod{Period: "2026-11", CostMicro: 9_000_000, Requests: 30},
		}
	}
	in.svc = in.service(profiles.Presets())
}

func TestAKeyShowsItsSpendTodayAndThisMonthBesideItsCaps(t *testing.T) {
	in, _ := withCredential(t)
	in.withSpend(t)
	created := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai", Policy: json.RawMessage(`{"daily_cap_micro":5000000}`)})
	got, err := in.svc.GetKey(as("owner"), admin.KeyRef{ID: created.Key.ID})
	if err != nil {
		t.Fatal(err)
	}
	if got.Spend == nil || got.Spend.Today.CostMicro != 1_500_000 || got.Spend.Today.CapMicro != 5_000_000 ||
		got.Spend.Month.CostMicro != 9_000_000 || got.Spend.Month.CapMicro != 0 || got.Spend.Today.UnmeteredRequests != 1 {
		t.Errorf("Spend = %+v", got.Spend)
	}
	list, err := in.svc.ListKeys(as("owner"), admin.KeyQuery{})
	if err != nil || len(list.Keys) != 1 || list.Keys[0].Spend == nil || list.Keys[0].Spend.Month.Requests != 30 {
		t.Errorf("ListKeys = %+v, %v: the list shows spend too", list, err)
	}
}

// Spend is a reading, not a record: the audit entries of a key must not hold it,
// or each would be stale the moment it was written.
func TestSpendIsNotWrittenToTheAudit(t *testing.T) {
	in, _ := withCredential(t)
	in.withSpend(t)
	created := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"})
	if created.Key.Spend != nil {
		t.Errorf("a new key came with spend: %+v", created.Key.Spend)
	}
	in.svc.UpdateKey(as("owner"), admin.KeyUpdate{ID: created.Key.ID, Note: ptr("x")})
	for _, e := range in.latest(t, 2) {
		if strings.Contains(string(e.After), "spend") || strings.Contains(string(e.Before), "spend") {
			t.Errorf("an audit entry holds spend: %+v", e)
		}
	}
}

func TestWithNoMeterAKeyShowsNoSpend(t *testing.T) {
	in, _ := withCredential(t)
	created := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"})
	got, err := in.svc.GetKey(as("owner"), admin.KeyRef{ID: created.Key.ID})
	if err != nil || got.Spend != nil {
		t.Errorf("GetKey = %+v, %v", got, err)
	}
}

func TestOneKeysReadProjectsItsMonthAndSaysWhatWarns(t *testing.T) {
	in, _ := withCredential(t)
	// The meter says today is 4 November, with $5 spent this month.
	in.spend = func(keyID, policy string) admin.KeySpend {
		return admin.KeySpend{Today: admin.SpendPeriod{Period: "2026-11-04"}, Month: admin.SpendPeriod{Period: "2026-11", CostMicro: 5_000_000}}
	}
	in.svc = in.service(profiles.Presets())
	k := in.createKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"}).Key
	own := in.createKey(t, admin.CreateKeyRequest{Name: "own", Upstream: "openai", Policy: []byte(`{"soft_budget_percents":[25,90]}`)}).Key
	// $1 on each of the 7 days before today, which the projection averages, and
	// an older day and today's own spend, which it does not.
	rows := []store.SpendRow{{KeyID: k.ID, Day: "2026-10-27", CostMicro: 100_000_000}, {KeyID: k.ID, Day: "2026-11-04", CostMicro: 100_000_000}}
	for _, day := range []string{"2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"} {
		rows = append(rows, store.SpendRow{KeyID: k.ID, Day: day, CostMicro: 1_000_000})
	}
	if err := in.store.Do(t.Context(), func(tx *store.Tx) error { return tx.AddSpend(rows) }); err != nil {
		t.Fatal(err)
	}
	got, err := in.svc.GetKey(as("owner"), admin.KeyRef{ID: k.ID})
	if err != nil {
		t.Fatal(err)
	}
	// $5 so far, and $1 for each of the 26 days left.
	if got.Spend.Month.ProjectedMicro != 31_000_000 || got.Spend.Today.ProjectedMicro != 0 {
		t.Errorf("projected %d this month, %d today", got.Spend.Month.ProjectedMicro, got.Spend.Today.ProjectedMicro)
	}
	if !slices.Equal(got.Spend.WarnPercents, []int{50, 80, 100}) {
		t.Errorf("warns at %v, want the install's", got.Spend.WarnPercents)
	}
	got, err = in.svc.GetKey(as("owner"), admin.KeyRef{ID: own.ID})
	if err != nil || !slices.Equal(got.Spend.WarnPercents, []int{25, 90}) {
		t.Errorf("warns at %v, %v, want the key's own", got.Spend.WarnPercents, err)
	}
	// $5 spent and nothing lately: the month ends where it stands.
	if got.Spend.Month.ProjectedMicro != 5_000_000 {
		t.Errorf("projected %d for a key idle all week", got.Spend.Month.ProjectedMicro)
	}
}
