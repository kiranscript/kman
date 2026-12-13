package admin_test

import (
	"slices"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const day = 24 * 60 * 60

func TestANewInstallHasTheDefaultSettings(t *testing.T) {
	in := newInstall(t)
	got, err := in.svc.Settings(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	want := admin.Settings{
		MaxKeyLifetimeSeconds:   365 * day,
		DefaultKeyTTLSeconds:    90 * day,
		SpendTimezone:           "UTC",
		SoftBudgetPercents:      []int{50, 80, 100},
		LearningPeriodSeconds:   7 * day,
		Retention:               admin.RetentionDefault,
		UpdateCheck:             false,
		TrustedProxies:          []string{},
		DashboardTrustedProxies: []string{},
	}
	if !equalSettings(got, want) {
		t.Errorf("Settings = %+v, want %+v", got, want)
	}
}

func TestUpdateSettingsChangesOnlyWhatItNames(t *testing.T) {
	in := newInstall(t)
	ttl, tz := int64(30*day), "America/New_York"
	got, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{DefaultKeyTTLSeconds: &ttl, SpendTimezone: &tz})
	if err != nil {
		t.Fatal(err)
	}
	want := admin.Settings{
		MaxKeyLifetimeSeconds:   365 * day,
		DefaultKeyTTLSeconds:    30 * day,
		SpendTimezone:           tz,
		SoftBudgetPercents:      []int{50, 80, 100},
		LearningPeriodSeconds:   7 * day,
		Retention:               admin.RetentionDefault,
		TrustedProxies:          []string{},
		DashboardTrustedProxies: []string{},
	}
	if !equalSettings(got, want) {
		t.Errorf("UpdateSettings = %+v, want %+v", got, want)
	}
	again, err := in.svc.Settings(as("owner"))
	if err != nil || !equalSettings(again, want) {
		t.Errorf("Settings after the update = %+v, %v; want %+v", again, err, want)
	}
	pcts := []int{75, 100}
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{SoftBudgetPercents: &pcts}); err != nil {
		t.Fatal(err)
	}
	var actions []string
	for _, e := range in.latest(t, 3) {
		actions = append(actions, e.TargetID)
	}
	if want := []string{"default_key_ttl", "spend_timezone", "soft_budget_defaults"}; !slices.Equal(actions, want) {
		t.Errorf("audited settings %v, want %v", actions, want)
	}
}

func TestAnUpdateThatChangesNothingIsNotAudited(t *testing.T) {
	in := newInstall(t)
	before := len(in.latest(t, 100))
	tz := "UTC"
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{SpendTimezone: &tz}); err != nil {
		t.Fatal(err)
	}
	if after := len(in.latest(t, 100)); after != before {
		t.Errorf("setting a value to itself wrote %d audit entries", after-before)
	}
}

func TestUpdateSettingsRefusesBadValues(t *testing.T) {
	in := newInstall(t)
	i := func(n int64) *int64 { return &n }
	s := func(v string) *string { return &v }
	p := func(v ...int) *[]int { return &v }
	for name, u := range map[string]admin.SettingsUpdate{
		"nothing":                        {},
		"a TTL past the lifetime":        {DefaultKeyTTLSeconds: i(400 * day)},
		"a lifetime under the TTL":       {MaxKeyLifetimeSeconds: i(30 * day)},
		"a zero lifetime (never)":        {MaxKeyLifetimeSeconds: i(0)},
		"a lifetime over ten years":      {MaxKeyLifetimeSeconds: i(3651 * day)},
		"a TTL under an hour":            {DefaultKeyTTLSeconds: i(59 * 60)},
		"an unknown time zone":           {SpendTimezone: s("Mars/Olympus")},
		"the local time zone":            {SpendTimezone: s("Local")},
		"an empty time zone":             {SpendTimezone: s("")},
		"percentages out of order":       {SoftBudgetPercents: p(80, 50)},
		"a repeated percentage":          {SoftBudgetPercents: p(50, 50)},
		"a zero percentage":              {SoftBudgetPercents: p(0, 50)},
		"a percentage over 1000":         {SoftBudgetPercents: p(50, 1001)},
		"more than ten percentages":      {SoftBudgetPercents: p(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11)},
		"a fine TTL beside a bad zone":   {DefaultKeyTTLSeconds: i(7 * day), SpendTimezone: s("Nowhere")},
		"a negative learning period":     {LearningPeriodSeconds: i(-1)},
		"a learning period over 90 days": {LearningPeriodSeconds: i(91 * day)},
	} {
		if _, err := in.svc.UpdateSettings(as("owner"), u); code(err) != admin.CodeInvalid {
			t.Errorf("%s = %v, want invalid", name, err)
		}
	}
	// A lifetime and a TTL may move together.
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{MaxKeyLifetimeSeconds: i(30 * day), DefaultKeyTTLSeconds: i(7 * day)}); err != nil {
		t.Errorf("lowering both together = %v", err)
	}
	// No soft budgets by default is allowed.
	if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{SoftBudgetPercents: p()}); err != nil {
		t.Errorf("clearing the soft-budget defaults = %v", err)
	}
	got, err := in.svc.Settings(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	if got.SpendTimezone != "UTC" || got.DefaultKeyTTLSeconds != 7*day || len(got.SoftBudgetPercents) != 0 {
		t.Errorf("Settings = %+v", got)
	}
}

func equalSettings(a, b admin.Settings) bool {
	return a.MaxKeyLifetimeSeconds == b.MaxKeyLifetimeSeconds && a.DefaultKeyTTLSeconds == b.DefaultKeyTTLSeconds &&
		a.SpendTimezone == b.SpendTimezone && slices.Equal(a.SoftBudgetPercents, b.SoftBudgetPercents) &&
		a.ExposeClientAddresses == b.ExposeClientAddresses && a.LearningPeriodSeconds == b.LearningPeriodSeconds &&
		a.Retention == b.Retention && a.UpdateCheck == b.UpdateCheck &&
		slices.Equal(a.TrustedProxies, b.TrustedProxies) && slices.Equal(a.DashboardTrustedProxies, b.DashboardTrustedProxies)
}

// The learning period is how long a key's location rules only record (#89). It
// has a default, a setting, and 0 for no learning period at all.
func TestTheLearningPeriodIsASettingThatMayBeZero(t *testing.T) {
	in := newInstall(t)
	for _, secs := range []int64{0, 3600, 30 * day, 90 * day} {
		if _, err := in.svc.UpdateSettings(as("owner"), admin.SettingsUpdate{LearningPeriodSeconds: &secs}); err != nil {
			t.Fatalf("learning period of %d s = %v", secs, err)
		}
		got, err := in.svc.Settings(as("owner"))
		if err != nil || got.LearningPeriodSeconds != secs {
			t.Errorf("Settings after setting %d = %+v, %v", secs, got, err)
		}
	}
	e := in.latest(t, 1)[0]
	if e.TargetID != "learning_period" || e.Action != "settings.set" {
		t.Errorf("audit entry = %+v, want settings.set of learning_period", e)
	}
}

func TestRuntimeSettingsPersistValidateAuditAndNotifyOnChange(t *testing.T) {
	in := newInstall(t)
	var notified []admin.Settings
	svc := admin.New(admin.Options{
		Store:            in.store,
		Now:              func() time.Time { return in.now },
		OnSettingsChange: func(s admin.Settings) { notified = append(notified, s) },
	})

	ret := admin.RetentionKeepEverything
	uc := true
	tp := []string{"10.0.0.0/8", "192.0.2.7", "::ffff:192.0.2.9", "fd00::1"}
	dp := []string{"127.0.0.1", "fd00::/8"}
	got, err := svc.UpdateSettings(as("owner"), admin.SettingsUpdate{
		Retention:               &ret,
		UpdateCheck:             &uc,
		TrustedProxies:          &tp,
		DashboardTrustedProxies: &dp,
	})
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	if got.Retention != ret || !got.UpdateCheck || !slices.Equal(got.TrustedProxies, tp) || !slices.Equal(got.DashboardTrustedProxies, dp) {
		t.Errorf("UpdateSettings = %+v", got)
	}
	if len(notified) != 1 || !equalSettings(notified[0], got) {
		t.Fatalf("OnSettingsChange got %+v, want 1 call with %+v", notified, got)
	}

	// Reload from SQLite via a fresh Service without SettingDefaults.
	reloaded, err := admin.New(admin.Options{Store: in.store, Now: func() time.Time { return in.now }}).Settings(as("owner"))
	if err != nil || !equalSettings(reloaded, got) {
		t.Fatalf("reloaded Settings = %+v, %v; want %+v", reloaded, err, got)
	}

	// A no-op update neither audits nor triggers OnSettingsChange.
	beforeAudit := len(in.latest(t, 100))
	if _, err := svc.UpdateSettings(as("owner"), admin.SettingsUpdate{Retention: &ret}); err != nil {
		t.Fatal(err)
	}
	if len(notified) != 1 {
		t.Errorf("no-op update triggered OnSettingsChange (%d calls)", len(notified))
	}
	if len(in.latest(t, 100)) != beforeAudit {
		t.Errorf("no-op update wrote audit entries")
	}

	// All four changes were audited via settings.set.
	var ids []string
	for _, e := range in.latest(t, 4) {
		if e.Action != "settings.set" {
			t.Errorf("audit action = %q, want settings.set", e.Action)
		}
		ids = append(ids, e.TargetID)
	}
	if want := []string{"retention", "update_check", "trusted_proxies", "dashboard_trusted_proxies"}; !slices.Equal(ids, want) {
		t.Errorf("audited targets = %v, want %v", ids, want)
	}

	// Invalid values are refused and do not notify.
	s := func(v string) *string { return &v }
	ps := func(v ...string) *[]string { return &v }
	for name, bad := range map[string]admin.SettingsUpdate{
		"empty retention":              {Retention: s("")},
		"unknown retention":            {Retention: s("forever")},
		"hostname in trusted_proxies":  {TrustedProxies: ps("proxy.example.com")},
		"bad prefix in trusted":        {TrustedProxies: ps("10.0.0.0/33")},
		"empty entry in trusted":       {TrustedProxies: ps("")},
		"hostname in dashboard_proxies": {DashboardTrustedProxies: ps("dash.example.com")},
		"bad prefix in dashboard":      {DashboardTrustedProxies: ps("fd00::/129")},
	} {
		if _, err := svc.UpdateSettings(as("owner"), bad); code(err) != admin.CodeInvalid {
			t.Errorf("%s: UpdateSettings = %v, want invalid", name, err)
		}
	}
	if len(notified) != 1 {
		t.Errorf("invalid updates triggered OnSettingsChange (%d calls)", len(notified))
	}

	// Empty proxy lists are permitted (clearing proxies).
	empty := []string{}
	cleared, err := svc.UpdateSettings(as("owner"), admin.SettingsUpdate{TrustedProxies: &empty, DashboardTrustedProxies: &empty})
	if err != nil || len(cleared.TrustedProxies) != 0 || len(cleared.DashboardTrustedProxies) != 0 {
		t.Errorf("clearing proxies = %+v, %v", cleared, err)
	}
}

func TestSettingDefaultsServeAsFallbackUntilPersistedInStore(t *testing.T) {
	in := newInstall(t)
	defaults := admin.DefaultSettings()
	defaults.Retention = admin.RetentionKeepEverything
	defaults.UpdateCheck = true
	defaults.TrustedProxies = []string{"10.0.0.0/8"}
	defaults.DashboardTrustedProxies = []string{"127.0.0.1"}

	svc := admin.New(admin.Options{
		Store:           in.store,
		Now:             func() time.Time { return in.now },
		SettingDefaults: &defaults,
	})
	got, err := svc.Settings(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	if !equalSettings(got, defaults) {
		t.Fatalf("Settings with fallback defaults = %+v, want %+v", got, defaults)
	}

	// Updating to the fallback value is a no-op (nothing persisted or audited).
	before := len(in.latest(t, 100))
	ucTrue := true
	if _, err := svc.UpdateSettings(as("owner"), admin.SettingsUpdate{UpdateCheck: &ucTrue}); err != nil {
		t.Fatal(err)
	}
	if len(in.latest(t, 100)) != before {
		t.Errorf("updating to fallback value wrote audit entries")
	}

	// Updating away from fallback persists to SQLite and overrides fallback even on restart.
	ucFalse := false
	retDefault := admin.RetentionDefault
	if _, err := svc.UpdateSettings(as("owner"), admin.SettingsUpdate{UpdateCheck: &ucFalse, Retention: &retDefault}); err != nil {
		t.Fatal(err)
	}
	// Fresh service with the same static SettingDefaults still sees persisted values.
	svc2 := admin.New(admin.Options{
		Store:           in.store,
		Now:             func() time.Time { return in.now },
		SettingDefaults: &defaults,
	})
	got2, err := svc2.Settings(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	if got2.UpdateCheck || got2.Retention != admin.RetentionDefault || !slices.Equal(got2.TrustedProxies, []string{"10.0.0.0/8"}) {
		t.Errorf("Settings after persisted override = %+v", got2)
	}
}
