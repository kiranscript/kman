package e2e_test

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestNoLegacyBrowserOrTemplTestsRemainInE2E verifies that legacy chromedp
// browser tests are gone from ./e2e and Playwright runs in CI's dashboard-browser job.
func TestNoLegacyBrowserOrTemplTestsRemainInE2E(t *testing.T) {
	files, err := filepath.Glob("*_test.go")
	if err != nil {
		t.Fatal(err)
	}
	fset := token.NewFileSet()
	for _, file := range files {
		parsed, err := parser.ParseFile(fset, file, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, imp := range parsed.Imports {
			if strings.Contains(imp.Path.Value, "chromedp") || strings.Contains(imp.Path.Value, "a-h/templ") {
				t.Errorf("%s still imports %s", file, imp.Path.Value)
			}
		}
	}

	workflow, err := os.ReadFile("../.github/workflows/ci.yml")
	if err != nil {
		t.Fatal(err)
	}
	norm := strings.ReplaceAll(string(workflow), "\r\n", "\n")
	if strings.Contains(norm, "templ generate") {
		t.Error(".github/workflows/ci.yml still runs templ generate")
	}
	_, job, found := strings.Cut(norm, "\n  dashboard-browser:\n")
	if !found {
		t.Fatal(".github/workflows/ci.yml has no dashboard-browser job")
	}
	for _, line := range strings.Split(job, "\n") {
		if strings.HasPrefix(line, "  ") && !strings.HasPrefix(line, "   ") && strings.TrimSpace(line) != "" && strings.HasSuffix(strings.TrimSpace(line), ":") {
			job, _, _ = strings.Cut(job, "\n"+line)
			break
		}
	}
	for _, want := range []string{"npm --prefix web ci", "npm --prefix web run test:e2e"} {
		if !strings.Contains(job, want) {
			t.Errorf("dashboard-browser job in ci.yml lacks %q", want)
		}
	}
}
