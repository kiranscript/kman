package cli_test

import (
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/cli"
)

func TestExitCodes(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	for _, tc := range []struct {
		args []string
		code int
	}{
		{[]string{"admin-token", "list"}, cli.ExitOK},
		{[]string{"admin-token", "list", "--help"}, cli.ExitOK},
		{[]string{"admin-token", "list", "--bogus"}, cli.ExitError},
		{[]string{"nonsense"}, cli.ExitError},
		{[]string{"tui"}, cli.ExitError},
		{[]string{"admin-token", "create", "owner"}, cli.ExitError},
	} {
		if r := in.run(t, nil, "", tc.args...); r.code != tc.code {
			t.Errorf("kman %s = %d, want %d: %s", strings.Join(tc.args, " "), r.code, tc.code, r.stderr)
		}
	}
	if cli.ExitFindings != 3 {
		t.Errorf("ExitFindings = %d, want 3 (SPEC §12)", cli.ExitFindings)
	}
}

func TestFlagsMayFollowArguments(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	in.kman(t, "admin-token", "create", "--json", "ci")
	in.kman(t, "admin-token", "create", "deploy", "--json")
}

func TestCommandsListsTheOnlineCommands(t *testing.T) {
	got := strings.Join(cli.Commands(), " ")
	if got != "dashboard login logout admin-token settings audit incidents incident known-source events price upstream credential key canary backup prune exposure channel" {
		t.Errorf("Commands = %q", got)
	}
}

// A command with subcommands says what each does, grouped where it has many,
// and asking for help is not an error.
func TestKeyHelpGroupsTheSubcommandsAndSaysWhatEachDoes(t *testing.T) {
	in := newInstall(t)
	r := in.run(t, nil, "", "key", "--help")
	if r.code != cli.ExitOK {
		t.Errorf("kman key --help exited %d, stderr %q", r.code, r.stderr)
	}
	if !strings.HasPrefix(r.stdout, "usage: kman key <create|list|show|") {
		t.Errorf("the first line is not the usage line:\n%s", r.stdout)
	}
	for _, want := range []string{"Make and look at keys", "See where a key is used", "Change a key",
		"create     make a virtual key for an app", "revoke     end a key for good"} {
		if !strings.Contains(r.stdout, want) {
			t.Errorf("kman key --help lacks %q:\n%s", want, r.stdout)
		}
	}
	if bare := in.run(t, nil, "", "key"); bare.code != cli.ExitError || !strings.Contains(bare.stderr, "revoke") {
		t.Errorf("bare kman key: exit %d, stderr:\n%s", bare.code, bare.stderr)
	}
}

// Every subcommand a command accepts is described, and none that it does not.
func TestEveryCommandWithSubcommandsDescribesEachOne(t *testing.T) {
	in := newInstall(t)
	for _, name := range []string{"key", "upstream", "credential", "canary", "incident", "known-source", "channel", "admin-token", "price", "settings"} {
		r := in.run(t, nil, "", name, "help")
		first, rest, _ := strings.Cut(r.stdout, "\n")
		m := regexp.MustCompile(`^usage: kman \S+ <([a-z|-]+)>`).FindStringSubmatch(first)
		if r.code != cli.ExitOK || m == nil {
			t.Errorf("kman %s help: exit %d, output %q", name, r.code, r.stdout)
			continue
		}
		subs := strings.Split(m[1], "|")
		var described []string
		for _, line := range strings.Split(rest, "\n") {
			if f := strings.Fields(line); strings.HasPrefix(line, "  ") && len(f) > 1 {
				described = append(described, f[0])
			}
		}
		slices.Sort(subs)
		slices.Sort(described)
		if !slices.Equal(subs, described) {
			t.Errorf("kman %s accepts %v but help describes %v", name, subs, described)
		}
	}
}
