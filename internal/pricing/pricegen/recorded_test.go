package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var update = flag.Bool("update", false, "rewrite the recorded results from what this generator answers now")

// recorded holds one folder a case: the files a generator reads, and in want
// what it made of them. The TypeScript generator, which the weekly job runs, is
// tested against the same folders, so the two can't drift apart.
const recorded = "../../../tools/ts/pricegen/testdata"

// TestTheRecordedResultsAreWhatThisGeneratorAnswers runs generate, then check
// against old.json where a case has one, on every case. To record again:
//
//	go test ./internal/pricing/pricegen -run Recorded -update
func TestTheRecordedResultsAreWhatThisGeneratorAnswers(t *testing.T) {
	cases, err := filepath.Glob(recorded + "/*/litellm.json")
	if err != nil || len(cases) == 0 {
		t.Fatalf("no cases: %v", err)
	}
	for _, file := range cases {
		dir := filepath.Dir(file)
		t.Run(filepath.Base(dir), func(t *testing.T) {
			got := answers(t, dir)
			for _, name := range []string{"table.json", "report.md", "flags.md", "run.txt"} {
				path := filepath.Join(dir, "want", name)
				if *update {
					if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, []byte(got[name]), 0o644); err != nil {
						t.Fatal(err)
					}
				}
				want, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if got[name] != strings.ReplaceAll(string(want), "\r\n", "\n") {
					t.Errorf("%s =\n%s\nwant\n%s", name, got[name], want)
				}
			}
		})
	}
}

// answers runs both commands on a case. A file that isn't written is empty.
// run.txt has the exit codes and what went to stderr, without the wording of an
// error, which is each generator's own.
func answers(t *testing.T, dir string) map[string]string {
	t.Helper()
	tmp := t.TempDir()
	in := func(name string) string { return filepath.Join(dir, name) }
	table, report := filepath.Join(tmp, "table.json"), filepath.Join(tmp, "report.md")
	old, err := os.ReadFile(in("old.json"))
	if err == nil {
		err = os.WriteFile(table, old, 0o600)
	} else if errors.Is(err, fs.ErrNotExist) {
		err = nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var ran strings.Builder
	call := func(args ...string) string {
		var stdout, stderr bytes.Buffer
		code := run(args, &stdout, &stderr, now.UTC)
		fmt.Fprintf(&ran, "%s: exit %d\n", args[0], code)
		for line := range strings.Lines(stderr.String()) {
			if code == 0 || strings.HasPrefix(line, "::") {
				ran.WriteString(line)
			}
		}
		return stdout.String()
	}
	got := map[string]string{}
	call("generate", "--litellm", in("litellm.json"), "--genai", in("genai.json"), "--modelsdev", in("modelsdev.json"),
		"--reviewed", in("reviewed.json"), "--out", table, "--report", report)
	if !strings.Contains(ran.String(), "exit 1") {
		args := []string{"check", "--github", "--table", table, "--reviewed", in("reviewed.json")}
		if old != nil {
			args = append(args, "--base", in("old.json"))
		}
		got["flags.md"] = call(args...)
	}
	got["run.txt"] = ran.String()
	for name, path := range map[string]string{"table.json": table, "report.md": report} {
		raw, err := os.ReadFile(path)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			t.Fatal(err)
		}
		got[name] = string(raw)
	}
	return got
}
