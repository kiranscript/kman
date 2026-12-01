package admin_test

import (
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/profiles"
)

// An app is pointed at kman by its base URL, which a key's page shows long after
// the one response that made the key.
func TestAnUpstreamsReadsSayTheBaseURLToGiveAnApp(t *testing.T) {
	in, _ := withCredential(t)
	in.proxyURL = "http://127.0.0.1:8080"
	in.svc = in.service(profiles.Presets())
	got, err := in.svc.ListUpstreams(as("owner"))
	if err != nil || len(got.Upstreams) != 1 || got.Upstreams[0].BaseURL != "http://127.0.0.1:8080/v1" {
		t.Fatalf("ListUpstreams = %+v, %v", got, err)
	}
	one, err := in.svc.GetUpstream(as("owner"), admin.UpstreamRef{Ref: "openai"})
	if err != nil || one.BaseURL != "http://127.0.0.1:8080/v1" {
		t.Errorf("GetUpstream: base URL %q, %v", one.BaseURL, err)
	}
	renamed := "openai-eu"
	if _, err := in.svc.UpdateUpstream(as("owner"), admin.UpstreamUpdate{Ref: "openai", Name: &renamed}); err != nil {
		t.Fatal(err)
	}
	for _, e := range in.latest(t, 1) {
		if strings.Contains(string(e.After), "base_url") {
			t.Errorf("the audit log records where kman listens: %s", e.After)
		}
	}
}
