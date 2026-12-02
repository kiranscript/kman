package admin_test

import (
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func TestEachFieldOfANewUpstreamIsCheckedByItself(t *testing.T) {
	host, port, base := "exa mple.com", 70000, "v1"
	paths := []string{"GET /ok", "/no-method", "post /lower"}
	got := admin.CheckUpstreamRequest(admin.AddUpstreamRequest{Name: "My API", UpstreamSettings: admin.UpstreamSettings{Host: &host, Port: &port, SDKBasePath: &base, Paths: &paths}})
	var fields []string
	for _, p := range got {
		fields = append(fields, p.Field)
	}
	if want := []string{"name", "host", "port", "sdk_base_path", "path_allowlist", "path_allowlist"}; !slices.Equal(fields, want) {
		t.Fatalf("fields %v: %v", fields, got)
	}
	if !strings.Contains(got[4].Message, "/no-method") || !strings.Contains(got[5].Message, "post /lower") {
		t.Errorf("which rule is wrong is not said: %v", got)
	}
	// What is not given is not checked, and what is sound passes.
	host, port, base = "api.example.com", 8443, "/v1"
	if got := admin.CheckUpstreamRequest(admin.AddUpstreamRequest{Preset: "openai"}); len(got) != 0 {
		t.Errorf("a preset alone: %v", got)
	}
	if got := admin.CheckUpstreamRequest(admin.AddUpstreamRequest{Name: "mine", UpstreamSettings: admin.UpstreamSettings{Host: &host, Port: &port, SDKBasePath: &base, Paths: &[]string{"* /**"}}}); len(got) != 0 {
		t.Errorf("a sound upstream: %v", got)
	}
}
