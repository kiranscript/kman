package e2e_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// browserJobRun is the pattern by which the dashboard-browser job selects the
// tests of this package it runs with a browser.
var browserJobRun = regexp.MustCompile(`-run '([^']+)' \./e2e`)

// A test that drives a browser skips wherever none is named, which is
// everywhere but the dashboard-browser job: one that job does not select never
// runs, and shows as passed. So every test of this package that can reach for
// the browser is selected there. (All of internal/dashboard runs in that job.)
func TestEveryBrowserTestRunsInCI(t *testing.T) {
	workflow, err := os.ReadFile("../.github/workflows/ci.yml")
	if err != nil {
		t.Fatal(err)
	}
	// A Windows checkout ends its lines in CR LF.
	_, job, found := strings.Cut(strings.ReplaceAll(string(workflow), "\r\n", "\n"), "\n  dashboard-browser:\n")
	m := browserJobRun.FindStringSubmatch(job)
	if !found || m == nil {
		t.Fatal("the dashboard-browser job selects no test of ./e2e")
	}
	selected := regexp.MustCompile(m[1])

	files, err := filepath.Glob("*_test.go")
	if err != nil {
		t.Fatal(err)
	}
	// uses is, for each function of this package, the names it mentions.
	uses := map[string]map[string]bool{}
	for _, file := range files {
		parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range parsed.Decls {
			f, ok := decl.(*ast.FuncDecl)
			if !ok || f.Body == nil {
				continue
			}
			names := map[string]bool{}
			ast.Inspect(f.Body, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok {
					names[id.Name] = true
				}
				return true
			})
			if f.Recv == nil {
				uses[f.Name.Name] = names
			}
		}
	}
	// A function reaches the browser if it asks for it, or mentions one that does.
	reaches := map[string]bool{"browserOrSkip": true, "browserNamed": true}
	for grew := true; grew; {
		grew = false
		for name, names := range uses {
			for other := range names {
				if reaches[other] && !reaches[name] {
					reaches[name], grew = true, true
				}
			}
		}
	}
	found = false
	for name := range uses {
		if strings.HasPrefix(name, "Test") && name != "TestEveryBrowserTestRunsInCI" && reaches[name] {
			found = true
			if !selected.MatchString(name) {
				t.Errorf("%s drives a browser, and the dashboard-browser job in ci.yml does not run it: name it TestDashboardBrowser…, or add it to the job's -run pattern", name)
			}
		}
	}
	if !found {
		t.Error("no test was seen to drive a browser: this gate reads nothing")
	}
}
