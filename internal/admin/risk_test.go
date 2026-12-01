package admin_test

import (
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// A key at risk is the glossary's: open to any address, without a spend cap,
// close to its cap, or about to expire.
func TestAKeyAtRiskIsOpenUncappedNearItsCapOrAboutToExpire(t *testing.T) {
	now := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	day := 24 * time.Hour
	// safe is a key with nothing to report; each case spoils one thing of it.
	safe := func() admin.Key {
		return admin.Key{ID: "k1", Kind: "standard", Status: admin.KeyActive, Policy: json.RawMessage(`{"allowed_cidrs":["203.0.113.0/24"]}`),
			ExpiresAt: now.Add(30 * day),
			Spend:     &admin.KeySpend{Today: admin.SpendPeriod{CostMicro: 100, CapMicro: 1000}, Month: admin.SpendPeriod{CostMicro: 100, CapMicro: 10_000}}}
	}
	spend := func(today, month admin.SpendPeriod) func(*admin.Key) {
		return func(k *admin.Key) { k.Spend = &admin.KeySpend{Today: today, Month: month} }
	}
	policy := func(p string) func(*admin.Key) { return func(k *admin.Key) { k.Policy = json.RawMessage(p) } }
	for name, tc := range map[string]struct {
		spoil     func(*admin.Key)
		unmetered bool
		want      []admin.KeyRisk
	}{
		"nothing":              {spoil: func(*admin.Key) {}},
		"open to any address":  {spoil: policy(`{}`), want: []admin.KeyRisk{{Reason: admin.RiskOpenToEveryAddress}}},
		"a country lock":       {spoil: policy(`{"allowed_countries":["DE"]}`)},
		"no spend cap":         {spoil: spend(admin.SpendPeriod{}, admin.SpendPeriod{}), want: []admin.KeyRisk{{Reason: admin.RiskNoSpendCap}}},
		"a monthly cap alone":  {spoil: spend(admin.SpendPeriod{}, admin.SpendPeriod{CapMicro: 10})},
		"unmetered, so no cap": {spoil: spend(admin.SpendPeriod{}, admin.SpendPeriod{}), unmetered: true},
		"under 80% of its cap": {spoil: spend(admin.SpendPeriod{CostMicro: 799, CapMicro: 1000}, admin.SpendPeriod{})},
		"at 80% of its cap, counting what is reserved": {spoil: spend(admin.SpendPeriod{CostMicro: 700, ReservedMicro: 100, CapMicro: 1000}, admin.SpendPeriod{}),
			want: []admin.KeyRisk{{Reason: admin.RiskNearSpendCap, Period: admin.PeriodDaily, Used: 0.8}}},
		"the tighter of two caps": {spoil: spend(admin.SpendPeriod{CostMicro: 900, CapMicro: 1000}, admin.SpendPeriod{CostMicro: 12_000, CapMicro: 10_000}),
			want: []admin.KeyRisk{{Reason: admin.RiskNearSpendCap, Period: admin.PeriodMonthly, Used: 1.2}}},
		"spend unknown":      {spoil: func(k *admin.Key) { k.Spend = nil }},
		"expiring in 7 days": {spoil: func(k *admin.Key) { k.ExpiresAt = now.Add(7 * day) }},
		"expiring in under 7 days": {spoil: func(k *admin.Key) { k.ExpiresAt = now.Add(7*day - time.Second) },
			want: []admin.KeyRisk{{Reason: admin.RiskExpiringSoon, ExpiresAt: now.Add(7*day - time.Second)}}},
		"expired":  {spoil: func(k *admin.Key) { k.ExpiresAt, k.Policy = now, json.RawMessage(`{}`) }},
		"disabled": {spoil: func(k *admin.Key) { k.Status, k.Policy = admin.KeyDisabled, json.RawMessage(`{}`) }},
		"revoked":  {spoil: func(k *admin.Key) { k.Status, k.Policy = admin.KeyRevoked, json.RawMessage(`{}`) }},
		"a canary": {spoil: func(k *admin.Key) { k.Kind, k.Policy, k.ExpiresAt = "canary", json.RawMessage(`{}`), time.Time{} }},
		"everything at once": {spoil: func(k *admin.Key) {
			k.Policy, k.ExpiresAt, k.Spend = json.RawMessage(`{}`), now.Add(day), &admin.KeySpend{}
		}, want: []admin.KeyRisk{{Reason: admin.RiskOpenToEveryAddress}, {Reason: admin.RiskNoSpendCap}, {Reason: admin.RiskExpiringSoon, ExpiresAt: now.Add(day)}}},
	} {
		t.Run(name, func(t *testing.T) {
			k := safe()
			tc.spoil(&k)
			got, err := admin.KeyRisks(k, !tc.unmetered, now)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(got, tc.want) {
				t.Errorf("risks = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// Only the OpenAI and Anthropic profiles are metered: a cap on any other
// upstream refuses every request.
func TestOnlyProfiledUpstreamsAreMetered(t *testing.T) {
	for profile, want := range map[string]bool{"openai": true, "anthropic": true, "generic": false} {
		if got := (admin.Upstream{Profile: profile}).Metered(); got != want {
			t.Errorf("%s: metered %v", profile, got)
		}
	}
}
