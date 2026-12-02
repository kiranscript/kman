package dashboard

import (
	"os"
	"strings"
	"testing"
)

// Security review of v0.3.0, finding L-1: the hint for a retired secret, and
// GLOSSARY.md, said any use of one raises an alert. No code does: the rule
// "Retired secret used" is in SPEC §10 and is not built. A page that says
// kman will tell you of a use it does not look for is a lie that matters to an
// operator who has just rotated a leaked key. Take this test out when the rule
// is built.
func TestNothingPromisesAnAlertForARetiredSecretUntilTheRuleExists(t *testing.T) {
	if hint := glossary["Retired secret"]; strings.Contains(strings.ToLower(hint), "alert") {
		t.Errorf("the hint promises an alert: %q", hint)
	}
	raw, err := os.ReadFile("../../GLOSSARY.md")
	if err != nil {
		t.Fatal(err)
	}
	// A Windows checkout ends its lines in CR LF.
	_, entry, _ := strings.Cut(strings.ReplaceAll(string(raw), "\r\n", "\n"), "**Retired secret**:")
	entry, _, _ = strings.Cut(entry, "\n\n")
	if strings.Contains(strings.ToLower(entry), "alert") {
		t.Errorf("GLOSSARY.md promises an alert: %q", entry)
	}
}
