package admin_test

import (
	"slices"
	"testing"

	"github.com/kiranscript/kman/internal/registry"
)

func TestThePresetsAreListedWithWhatEachWouldCopy(t *testing.T) {
	in := newInstallWith(t, []registry.Preset{
		{Name: "second", Title: "Second API", Version: 3, Spec: registry.Spec{Profile: "generic", Host: "api.second.example", Port: 443, TLS: true,
			Paths: []string{"GET /v2/things"}, Auth: registry.Auth{Style: "basic"}, SDKBasePath: "/v2"}},
		{Name: "first", Title: "First API", Version: 1, Spec: registry.Spec{Profile: "openai", Host: "127.0.0.1", Port: 8080,
			Paths: []string{"POST /v1/chat/completions"}, Auth: registry.Auth{Style: "header", Header: "Authorization: Bearer {key}"}, SDKEnv: "FIRST_API_KEY"}},
	})
	before := len(in.allAudit(t))
	got, err := in.svc.ListPresets(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	// In the order kman lists them, which puts the best known first.
	if len(got.Presets) != 2 || got.Presets[0].Name != "second" || got.Presets[1].Name != "first" {
		t.Fatalf("presets %+v", got.Presets)
	}
	second, first := got.Presets[0], got.Presets[1]
	if second.Title != "Second API" || second.Version != 3 || second.Profile != "generic" || second.Auth.Style != "basic" ||
		second.BaseURL != "https://api.second.example/v2" || !slices.Equal(second.Paths, []string{"GET /v2/things"}) {
		t.Errorf("second: %+v", second)
	}
	// A port other than the scheme's own is part of the base URL.
	if first.BaseURL != "http://127.0.0.1:8080" || first.Port != 8080 || first.TLS || first.SDKEnv != "FIRST_API_KEY" {
		t.Errorf("first: %+v", first)
	}
	// What is returned is a copy.
	second.Paths[0] = "* /**"
	again, err := in.svc.ListPresets(as("owner"))
	if err != nil || again.Presets[0].Paths[0] != "GET /v2/things" {
		t.Errorf("a preset was changed through its read: %v %+v", err, again.Presets[0].Paths)
	}
	if after := len(in.allAudit(t)); after != before {
		t.Errorf("reading the presets was audited: %d entries, then %d", before, after)
	}
}
