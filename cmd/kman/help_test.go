package main

import (
	"context"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/cli"
)

// What a beginner types first: kman --help, kman help or kman -h print every
// command with what it does, in groups, and are not errors.
func TestHelpGroupsTheCommandsAndSaysWhatEachDoes(t *testing.T) {
	for _, arg := range []string{"--help", "-h", "help"} {
		s, stdout, stderr := testSys(t, nil)
		if code := run(t.Context(), []string{arg}, s); code != 0 {
			t.Errorf("kman %s exited %d, want 0", arg, code)
		}
		out := stdout.String()
		for _, want := range []string{"usage: kman <command>", "\nSetup\n", "\nKeys\n", "\nWatching\n", "\nIncidents\n", "\nMaintenance\n"} {
			if !strings.Contains(out, want) {
				t.Errorf("kman %s lacks %q:\n%s", arg, want, out)
			}
		}
		for _, line := range []*regexp.Regexp{regexp.MustCompile(`\n  serve +run the proxy and the admin API\n`), regexp.MustCompile(`\n  scan +find kman keys in files`)} {
			if !line.MatchString(out) {
				t.Errorf("kman %s lacks a line matching %s:\n%s", arg, line, out)
			}
		}
		if stderr.String() != "" {
			t.Errorf("kman %s wrote to stderr: %s", arg, stderr)
		}
	}
}

func TestHelpListsEveryCommandOnceInItsGroup(t *testing.T) {
	var listed []string
	for _, g := range helpGroups {
		for _, c := range g.commands {
			listed = append(listed, c[0])
			if c[1] == "" {
				t.Errorf("%s has no description", c[0])
			}
		}
	}
	want := append(slices.Clone(offline), cli.Commands()...)
	slices.Sort(listed)
	slices.Sort(want)
	if !slices.Equal(listed, want) {
		t.Errorf("help lists %v, but the commands are %v", listed, want)
	}
}

func TestAnUnknownCommandSaysSoAndPrintsTheGroupedHelp(t *testing.T) {
	s, stdout, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"nonsense"}, s); code != 1 {
		t.Errorf("exit %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), `unknown command "nonsense"`) || !strings.Contains(stderr.String(), "\nKeys\n") || stdout.String() != "" {
		t.Errorf("stdout %q, stderr:\n%s", stdout, stderr)
	}
}

// Plain kman --help describes the foreground launcher and omits any TUI command.
func TestPlainKmanHelpDescribesLauncher(t *testing.T) {
	s, stdout, _ := testSys(t, nil)
	if code := run(t.Context(), []string{"--help"}, s); code != 0 {
		t.Fatalf("kman --help exited %d", code)
	}
	out := stdout.String()
	if !strings.Contains(out, "kman on its own initializes if needed") || regexp.MustCompile(`init\|serve`).MatchString(out) {
		t.Errorf("kman --help printed:\n%s", out)
	}
}

// kman serve --help is help like any other command's: a usage line, what it
// does, the flags, and exit 0.
func TestServeHelpIsNotAnError(t *testing.T) {
	for _, arg := range []string{"--help", "-h"} {
		s, stdout, stderr := testSys(t, nil)
		if code := run(t.Context(), []string{"serve", arg}, s); code != 0 {
			t.Errorf("kman serve %s exited %d, want 0", arg, code)
		}
		out := stdout.String() + stderr.String()
		if !strings.HasPrefix(out, "usage: kman serve [--config-dir dir]") || !strings.Contains(out, "Run the proxy and the admin API") || strings.Contains(out, "Usage of serve") {
			t.Errorf("kman serve %s printed:\n%s", arg, out)
		}
	}
}

// Plain kman --help explains --no-open and no longer lists any TUI command.
func TestHelpMentionsNoOpenAndOmitsTUI(t *testing.T) {
	s, stdout, _ := testSys(t, nil)
	run(t.Context(), []string{"--help"}, s)
	out := stdout.String()
	if strings.Contains(out, "Other ways in") || regexp.MustCompile(`\btui\b`).MatchString(out) {
		t.Errorf("kman --help still lists a TUI:\n%s", out)
	}
	if !strings.Contains(out, "kman --no-open") {
		t.Errorf("kman --help does not say how to keep plain kman from opening the dashboard:\n%s", out)
	}

	s2, stdout2, stderr2 := testSys(t, nil)
	if code := run(t.Context(), []string{"tui"}, s2); code != 1 {
		t.Errorf("kman tui exited %d, want 1", code)
	}
	if !strings.Contains(stderr2.String(), `unknown command "tui"`) || stdout2.String() != "" {
		t.Errorf("kman tui: stdout %q, stderr:\n%s", stdout2, stderr2)
	}
}

func TestKmanNoOpenIsPlainKman(t *testing.T) {
	root := t.TempDir()
	adminAddr := reserveFreeLoopbackAddr(t)
	s, stdout, stderr := testSys(t, map[string]string{
		"HOME":            root,
		"XDG_CONFIG_HOME": filepath.Join(root, "cfg"),
		"XDG_DATA_HOME":   filepath.Join(root, "data"),
		proxyListenEnv:    "127.0.0.1:0",
		adminListenEnv:    adminAddr,
	})
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan int, 1)
	go func() { done <- run(ctx, []string{"--no-open", "--allow-debug"}, s) }()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	waitFor(t, stdout, "/ui/setup/", done)
	if !strings.Contains(stdout.String(), "http://kman.localhost:") {
		t.Errorf("kman --no-open printed:\n%s\nstderr:\n%s", stdout, stderr)
	}
}
