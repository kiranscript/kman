package main

import (
	"bytes"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var updateCLIReference = flag.Bool("update", false, "rewrite the committed CLI reference")

// cliReferencePath is the generated CLI reference (SPEC §16).
var cliReferencePath = filepath.Join("..", "..", "docs", "cli.md")

// staticUsage is the usage of the commands that take no flags.
var staticUsage = map[string]string{
	"keygen": "usage: kman keygen\n",
}

var subcommands = regexp.MustCompile(`^usage: kman \S+ <([a-z|-]+)>`)

// TestTheCLIReferenceIsCurrent fails when docs/cli.md is stale. The reference
// is the help every command prints, so it cannot say what the binary does not.
// Regenerate it with
//
//	go test ./cmd/kman -run CLIReferenceIsCurrent -update
func TestTheCLIReferenceIsCurrent(t *testing.T) {
	got := cliReference(t)
	if *updateCLIReference {
		if err := os.WriteFile(cliReferencePath, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(cliReferencePath)
	if err != nil {
		t.Fatalf("%v: run go test ./cmd/kman -run CLIReferenceIsCurrent -update", err)
	}
	if got != strings.ReplaceAll(string(want), "\r\n", "\n") { // a Windows checkout may have CRLF
		t.Errorf("%s is stale: run go test ./cmd/kman -run CLIReferenceIsCurrent -update", cliReferencePath)
	}
}

func TestEveryCommandIsInTheCLIReference(t *testing.T) {
	for _, name := range commands {
		if commandSummaries[name] == "" {
			t.Errorf("the command %s has no summary in commandSummaries", name)
		}
	}
	ref := cliReference(t)
	for _, name := range commands {
		if !strings.Contains(ref, "\n## `kman "+name+"`\n") {
			t.Errorf("the CLI reference has no section for %s", name)
		}
	}
}

// cliReference writes the reference, from the help each command prints.
func cliReference(t *testing.T) string {
	t.Helper()
	var b strings.Builder
	b.WriteString("# CLI reference\n\n")
	b.WriteString("Generated from the help each command prints; do not edit by hand. Regenerate it with\n" +
		"`go test ./cmd/kman -run CLIReferenceIsCurrent -update`. CI fails when it is stale.\n\n")
	b.WriteString("Running `kman` on its own initializes an install if needed, starts the server in the foreground, and opens the web dashboard " +
		"(or opens the dashboard of an already-running local server). `kman --no-open` leaves the browser closed. " +
		"Operational configuration and incident response live in the browser dashboard and the `/admin/v1` API.\n\n")
	b.WriteString("| Command | What it does |\n|---|---|\n")
	for _, name := range commands {
		fmt.Fprintf(&b, "| [`kman %s`](#kman-%s) | %s |\n", name, name, commandSummaries[name])
	}
	for _, name := range commands {
		fmt.Fprintf(&b, "\n## `kman %s`\n\n%s.\n", name, capitalise(commandSummaries[name]))
		help := helpFor(t, name)
		var subs []string
		if m := subcommands.FindStringSubmatch(help); m != nil {
			subs = strings.Split(m[1], "|")
		} else {
			fmt.Fprintf(&b, "\n```\n%s```\n", help)
		}
		for _, sub := range subs {
			fmt.Fprintf(&b, "\n### `kman %s %s`\n\n```\n%s```\n", name, sub, helpFor(t, name, sub))
		}
	}
	return b.String()
}

// helpFor is what `kman <args> -h` prints, run in process, with the home
// directory spelled $HOME so the reference does not depend on whose machine
// made it.
func helpFor(t *testing.T, args ...string) string {
	t.Helper()
	if u, ok := staticUsage[strings.Join(args, " ")]; ok {
		return u
	}
	s, stdout, stderr := testSys(t, map[string]string{"HOME": "$HOME"})
	run(t.Context(), append(slices.Clone(args), "-h"), s)
	var out bytes.Buffer
	out.WriteString(stdout.String())
	out.WriteString(stderr.String())
	if out.Len() == 0 {
		t.Fatalf("kman %s -h printed nothing", strings.Join(args, " "))
	}
	// Windows joins with a backslash, which the flag package's %q doubles.
	text := strings.NewReplacer(`$HOME\\.config\\kman`, "$HOME/.config/kman", `$HOME\.config\kman`, "$HOME/.config/kman").Replace(out.String())
	// The flag package heads its own flag sets "Usage of demo:".
	return strings.Replace(text, "Usage of "+args[0]+":", "usage: kman "+args[0]+" [flags]", 1)
}
