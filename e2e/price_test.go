package e2e_test

import (
	"slices"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func TestAPriceOverrideSurvivesARestartAndIsAudited(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)
	api.mustAddOpenAI(t, sentinel)

	ov := api.mustSetPriceOverride(t, admin.PriceOverrideSet{
		Model:       "gpt-5.4",
		InputMicro:  ptr(int64(3_000_000)),
		OutputMicro: ptr(int64(9_000_000)),
		MaxOutput:   ptr(int64(2000)),
	})
	if !slices.Contains(ov.Hides, "global") {
		t.Errorf("SetPriceOverride hides = %v, want global", ov.Hides)
	}
	api.mustSetPriceOverride(t, admin.PriceOverrideSet{
		Upstream:    "openai",
		Model:       "gpt-5.4-new",
		InputMicro:  ptr(int64(1_000_000)),
		OutputMicro: ptr(int64(2_000_000)),
		MaxOutput:   ptr(int64(10)),
	})
	if _, err := api.UpdateUpstream(t.Context(), admin.UpstreamUpdate{
		Ref:              "openai",
		UpstreamSettings: admin.UpstreamSettings{PriceMultiplierPPM: ptr(int64(1_100_000))},
	}); err != nil {
		t.Fatalf("UpdateUpstream price_multiplier_ppm: %v", err)
	}

	stopServer(t, s)
	s = h.serve(t)
	api = h.adminClient(t, s)

	got, err := api.ListPrices(t.Context(), admin.PriceQuery{Model: "gpt-5.4"})
	if err != nil {
		t.Fatalf("ListPrices: %v", err)
	}
	if len(got.Overrides) != 2 {
		t.Fatalf("after a restart, overrides = %+v", got.Overrides)
	}
	install := got.Overrides[0]
	if install.Model != "gpt-5.4" || install.InputMicro != 3_000_000 || len(install.Hides) == 0 {
		t.Errorf("the install-wide override = %+v", install)
	}
	filtered, err := api.ListPrices(t.Context(), admin.PriceQuery{Model: "gpt-5.4-new"})
	if err != nil {
		t.Fatalf("ListPrices(gpt-5.4-new): %v", err)
	}
	if len(filtered.Overrides) != 1 || filtered.Overrides[0].Upstream != "openai" {
		t.Errorf("ListPrices(gpt-5.4-new) overrides = %+v", filtered.Overrides)
	}
	if u := api.mustGetUpstream(t, "openai"); u.PriceMultiplierPPM != 1_100_000 {
		t.Errorf("GetUpstream(openai) price_multiplier_ppm = %d, want 1100000", u.PriceMultiplierPPM)
	}

	if _, err := api.RemovePriceOverride(t.Context(), admin.PriceOverrideRef{Model: "gpt-5.4"}); err != nil {
		t.Fatalf("RemovePriceOverride: %v", err)
	}
	if _, err := api.RemoveUpstream(t.Context(), admin.UpstreamRef{Ref: "openai"}); err != nil {
		t.Fatalf("RemoveUpstream: %v", err)
	}
	after, err := api.ListPrices(t.Context(), admin.PriceQuery{Model: "gpt-5.4"})
	if err != nil {
		t.Fatalf("ListPrices after remove: %v", err)
	}
	if len(after.Overrides) != 0 {
		t.Errorf("overrides that should be gone: %+v", after.Overrides)
	}
	audit := api.mustListAudit(t, admin.AuditQuery{})
	var sawSet, sawDelete bool
	for _, e := range audit.Entries {
		if e.Action == "price_override.set" {
			sawSet = true
		}
		if e.Action == "price_override.delete" {
			sawDelete = true
		}
	}
	if !sawSet || !sawDelete {
		t.Errorf("audit lacks price_override.set (%v) or price_override.delete (%v): %+v", sawSet, sawDelete, audit.Entries)
	}
}
