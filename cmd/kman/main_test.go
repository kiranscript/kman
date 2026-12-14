package main

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/pricing"
	"github.com/kiranscript/kman/internal/store"
)

func TestAnUnknownCommandIsAUsageErrorNamingOnlyMinimalCommands(t *testing.T) {
	s, _, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"nonsense"}, s); code != 1 {
		t.Errorf("kman nonsense exited %d, want 1 (SPEC §12: usage errors are errors)", code)
	}
	for _, name := range []string{"serve", "service", "reset-password", "demo", "keygen", "version"} {
		if !strings.Contains(stderr.String(), name) {
			t.Errorf("the usage line lacks %s: %s", name, stderr)
		}
	}
}

func TestRemovedOperationalCommandsAreRejected(t *testing.T) {
	removed := []string{
		"init", "rekey", "restore", "geoip", "scan",
		"login", "logout", "dashboard", "upstream", "credential",
		"key", "canary", "exposure", "events", "audit",
		"channel", "known-source", "incidents", "incident",
		"settings", "price", "admin-token", "backup", "prune", "tui",
	}
	for _, name := range removed {
		t.Run(name, func(t *testing.T) {
			s, stdout, stderr := testSys(t, nil)
			if code := run(t.Context(), []string{name}, s); code != 1 {
				t.Fatalf("kman %s exited %d, want 1", name, code)
			}
			if !strings.Contains(stderr.String(), `unknown command "`+name+`"`) {
				t.Errorf("kman %s stderr = %q, want unknown command", name, stderr)
			}
			if stdout.String() != "" {
				t.Errorf("kman %s wrote to stdout: %q", name, stdout)
			}
		})
	}
}

func TestTheBuiltinPricesReachAdmin(t *testing.T) {
	p := builtinPrices()
	if p.GeneratedAt.IsZero() || p.StaleAfter != 60*24*time.Hour {
		t.Errorf("table header: %v, stale after %v", p.GeneratedAt, p.StaleAfter)
	}
	var gpt, groq *admin.PriceModel
	for i, m := range p.Models {
		switch {
		case m.Preset == "" && m.Model == "gpt-5.4":
			gpt = &p.Models[i]
		case m.Preset == "groq" && m.Model == "openai/gpt-oss-120b":
			groq = &p.Models[i]
		}
	}
	if gpt == nil || groq == nil {
		t.Fatalf("missing rows: gpt-5.4 %v, groq %v", gpt, groq)
	}
	if gpt.InputMicro != 2500000 || gpt.OutputMicro != 15000000 || *gpt.CachedMicro != 250000 || gpt.MaxOutput != 128000 || !gpt.Reviewed {
		t.Errorf("gpt-5.4 = %+v", *gpt)
	}
	if len(gpt.LongContext) != 1 || gpt.LongContext[0] != (admin.PriceBand{AboveTokens: 272000, InputMicro: 5000000, OutputMicro: 22500000}) {
		t.Errorf("gpt-5.4 long context = %+v", gpt.LongContext)
	}
	if !slices.Contains(gpt.ServiceTiers, "flex") || !slices.IsSorted(gpt.ServiceTiers) {
		t.Errorf("gpt-5.4 tiers = %v", gpt.ServiceTiers)
	}
}

func TestBuiltinPricesStatusAgeAndStaleness(t *testing.T) {
	now := pricing.Builtin().GeneratedAt().AddDate(0, 0, 2)
	if st := builtinPrices().Status(now); st.AgeDays != 2 || st.Stale {
		t.Errorf("2 days old status = %+v, want AgeDays=2 Stale=false", st)
	}
	staleAt := pricing.Builtin().GeneratedAt().AddDate(0, 0, 61)
	if st := builtinPrices().Status(staleAt); st.AgeDays != 61 || !st.Stale {
		t.Errorf("61 days old status = %+v, want AgeDays=61 Stale=true", st)
	}
}

func TestBinaryAgeFromBuildDate(t *testing.T) {
	old := date
	t.Cleanup(func() { date = old })

	date = "2026-10-30T08:00:00Z"
	now := time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)
	built, days, ok := binaryAge(now)
	if !ok || days != 6 || built.UTC().Format(time.DateOnly) != "2026-10-30" {
		t.Errorf("binaryAge = (%v, %d, %v), want (2026-10-30, 6, true)", built, days, ok)
	}

	date = "not a date"
	if _, _, ok := binaryAge(now); ok {
		t.Error("binaryAge accepted invalid build date")
	}
}

func TestAdminsOverridesReachThePricesInForce(t *testing.T) {
	ctx := admin.WithCaller(t.Context(), admin.Caller{Actor: "owner"})
	at := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	now := func() time.Time { return at }
	st, err := store.Open(ctx, store.Options{Dir: t.TempDir(), Now: at})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	prices := pricing.NewPrices(pricing.Builtin())
	svc := admin.New(admin.Options{Store: st, Now: now, ApplyPrices: publishOverrides(prices)})
	micro := func(n int64) *int64 { return &n }
	cached := micro(500_000)
	req := admin.PriceOverrideSet{Model: "gpt-5.4", InputMicro: micro(1_000_000), OutputMicro: micro(2_000_000), MaxOutput: micro(1000)}
	req.CachedMicro = cached
	if _, err := svc.SetPriceOverride(ctx, req); err != nil {
		t.Fatal(err)
	}
	e, origin, ok := prices.Table().Resolve("", "", "gpt-5.4")
	if !ok || origin != pricing.OriginInstallOverride || e.Input != 1_000_000 || e.Output != 2_000_000 || e.MaxOutput != 1000 || e.Cached == nil || *e.Cached != 500_000 {
		t.Errorf("after set: %+v, %v, %v", e, origin, ok)
	}

	// A restart loads them from the store.
	restarted := pricing.NewPrices(pricing.Builtin())
	if err := admin.New(admin.Options{Store: st, Now: now, ApplyPrices: publishOverrides(restarted)}).Load(ctx); err != nil {
		t.Fatal(err)
	}
	if _, origin, _ := restarted.Table().Resolve("", "", "gpt-5.4"); origin != pricing.OriginInstallOverride {
		t.Errorf("after a restart, origin = %v", origin)
	}

	if _, err := svc.RemovePriceOverride(ctx, admin.PriceOverrideRef{Model: "gpt-5.4"}); err != nil {
		t.Fatal(err)
	}
	if _, origin, ok := prices.Table().Resolve("", "", "gpt-5.4"); !ok || origin != pricing.OriginGlobal {
		t.Errorf("after rm: origin %v, %v", origin, ok)
	}
}

func TestPublishOverridesKeepsUpstreamsApart(t *testing.T) {
	prices := pricing.NewPrices(pricing.Builtin())
	err := publishOverrides(prices)([]admin.PriceOverride{{UpstreamID: "up_a", Model: "m", InputMicro: 1, OutputMicro: 2, MaxOutput: 3}})
	if err != nil {
		t.Fatal(err)
	}
	if _, origin, ok := prices.Table().Resolve("up_a", "", "m"); !ok || origin != pricing.OriginUpstreamOverride {
		t.Errorf("on its upstream: %v, %v", origin, ok)
	}
	if _, _, ok := prices.Table().Resolve("up_b", "", "m"); ok {
		t.Error("it reached another upstream")
	}
}

func TestABadOverrideIsRefusedAndNamed(t *testing.T) {
	prices := pricing.NewPrices(pricing.Builtin())
	err := publishOverrides(prices)([]admin.PriceOverride{{Model: "m", MaxOutput: 0}})
	if err == nil || !strings.Contains(err.Error(), "m") {
		t.Errorf("err = %v", err)
	}
}
