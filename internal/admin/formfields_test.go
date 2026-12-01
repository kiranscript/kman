package admin_test

import (
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

// wantProblems checks that got names these fields, in order, each saying what
// is given of it.
func wantProblems(t *testing.T, got []admin.FieldProblem, want ...[2]string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("problems = %v, want %v", got, want)
	}
	for i, w := range want {
		if got[i].Field != w[0] || !strings.Contains(got[i].Message, w[1]) {
			t.Errorf("problem %d = %v, want %v", i, got[i], w)
		}
	}
}

func TestCheckCanaryRequestSaysWhatIsWrongWithEachField(t *testing.T) {
	wantProblems(t, admin.CheckCanaryRequest(admin.CreateCanaryRequest{Planted: "a wiki page"}))
	bad := admin.CreateCanaryRequest{Name: "My Canary", Planted: "  ", Format: "yaml", Var: "lower", BaseURL: "ftp://x", Tags: []string{"ok", "ok"}, Ignore: []string{"0.0.0.0/0"}}
	got := admin.CheckCanaryRequest(bad)
	wantProblems(t, got, [2]string{"name", "use 1 to 63"}, [2]string{"planted", "say where"}, [2]string{"format", "env, mcp, shell or ci"},
		[2]string{"var", "capital letters"}, [2]string{"base_url", "not an http or https URL"}, [2]string{"tags", "given twice"}, [2]string{"ignore", "too wide"})
	in := newInstall(t)
	if _, err := in.svc.CreateCanary(as("owner"), bad); err == nil || err.Error() != got[0].Message {
		t.Errorf("CreateCanary says %v, the check %q", err, got[0].Message)
	}
}

func TestCheckKnownSourceSaysWhatIsWrongWithEachField(t *testing.T) {
	wantProblems(t, admin.CheckKnownSource(admin.AddKnownSourceRequest{Kind: "country", Value: "DE", Label: "Office"}))
	bad := admin.AddKnownSourceRequest{Kind: "cidr", Value: "10.0.0.0/8", Label: ""}
	got := admin.CheckKnownSource(bad)
	wantProblems(t, got, [2]string{"label", "needs a label"}, [2]string{"value", "too wide"})
	wantProblems(t, admin.CheckKnownSource(admin.AddKnownSourceRequest{Kind: "city", Value: "Berlin", Label: "x"}), [2]string{"kind", "cidr, country, asn or client"})
	in := newInstall(t)
	if _, err := in.svc.AddKnownSource(as("owner"), bad); err == nil || err.Error() != got[0].Message {
		t.Errorf("AddKnownSource says %v, the check %q", err, got[0].Message)
	}
}
