package e2e_test

import (
	"encoding/json"
	"os/exec"
	"runtime"
	"slices"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// The README shows the quickstart's lines, and they must stay the same lines.
func TestTheREADMEQuickstartIsTheQuickstart(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("doc-steps.sh needs a Unix shell")
	}
	want := docSteps(t, "docs/quickstart.md", "quickstart")
	if got := docSteps(t, "README.md", "quickstart"); !slices.Equal(got, want) {
		t.Errorf("README.md's quickstart lines differ from docs/quickstart.md's:\n%q\n%q", got, want)
	}
}

// The commands docs/policy.md shows are accepted, one after the other, by a
// running kman. Each replaces the key's whole policy, as it says.
func TestThePolicyDocExamplesAreAccepted(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("the examples are for a Unix shell")
	}
	if _, err := exec.LookPath("curl"); err != nil {
		t.Skip("curl is not installed")
	}
	p := behindKmanAPIAs(t, "openai-chat", "openai")
	h := p.h.with(
		"KMAN_ADMIN_URL=http://"+p.s.admin,
		"KMAN_ADMIN_TOKEN="+p.h.adminToken,
		"KEY_ID="+p.id(),
	)
	lines := docSteps(t, "docs/policy.md", "policy")
	if len(lines) < 5 {
		t.Fatalf("docs/policy.md has only %d example lines: %q", len(lines), lines)
	}
	runScript(t, h, "", lines)
	k, err := p.api.GetKey(t.Context(), admin.KeyRef{ID: p.id()})
	if err != nil {
		t.Fatalf("GetKey: %v", err)
	}
	var policy map[string]int
	if err := json.Unmarshal(k.Policy, &policy); err != nil || policy["daily_cap_micro"] != 5000000 || policy["monthly_cap_micro"] != 50000000 || policy["rpm_limit"] != 120 {
		t.Errorf("after the policy examples the key's policy is %s, not the last one shown", k.Policy)
	}
}
