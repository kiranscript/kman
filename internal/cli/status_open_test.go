package cli_test

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/cli"
)

// plainKman runs plain kman at a terminal, or not, under WSL so that a sign-in
// link is printed where a test can read it and no browser is started.
func (in *install) plainKman(t *testing.T, interactive bool, opts cli.StatusOptions) string {
	t.Helper()
	var stdout, stderr bytes.Buffer
	env := in.env(map[string]string{"WSL_DISTRO_NAME": "Ubuntu"}, "", &stdout, &stderr)
	env.Interactive = interactive
	env.Initialised = func() bool { return true }
	if code := cli.Status(context.Background(), env, opts); code != cli.ExitOK {
		t.Errorf("plain kman exited %d", code)
	}
	if stderr.Len() != 0 {
		t.Errorf("plain kman wrote to stderr: %s", stderr.String())
	}
	return stdout.String()
}

const signInLink = "http://kman.localhost:8082/ui/login/"

func TestPlainKmanAtATerminalSignsInToTheDashboard(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	in.withDashboard(t)
	out := in.plainKman(t, true, cli.StatusOptions{Footer: "the footer"})
	summary, link, found := strings.Cut(out, signInLink)
	if !found {
		t.Fatalf("no sign-in link in:\n%s", out)
	}
	// The link works for 60 seconds, so it comes last, after everything to read.
	if !strings.Contains(summary, "kman is running, with no upstream.") || !strings.Contains(summary, "the footer\n") ||
		!strings.Contains(summary, "kman --no-open") || strings.Count(link, "\n") != 1 {
		t.Errorf("want the summary, the footer, how to turn this off and then the link:\n%s", out)
	}
}

// A script must never make a sign-in link, and neither must an operator who
// said not to, or a server with no dashboard to sign in to.
func TestPlainKmanMakesNoSignInLink(t *testing.T) {
	for name, tc := range map[string]struct {
		interactive, noDashboard bool
		opts                     cli.StatusOptions
	}{
		"in a script":                     {interactive: false},
		"with --no-open":                  {interactive: true, opts: cli.StatusOptions{NoOpen: true}},
		"from a server with no dashboard": {interactive: true, noDashboard: true},
	} {
		t.Run(name, func(t *testing.T) {
			in := newInstall(t).loggedIn(t)
			if !tc.noDashboard {
				in.withDashboard(t)
			}
			out := in.plainKman(t, tc.interactive, tc.opts)
			if strings.Contains(out, "/ui/login/") || strings.Contains(out, "Signing you in") {
				t.Errorf("it made a sign-in link:\n%s", out)
			}
			if audit := in.kman(t, "audit"); strings.Contains(audit, "dashboard.login_link") {
				t.Errorf("the audit log has a sign-in link:\n%s", audit)
			}
		})
	}
}

// With an incident to answer, the link goes to it.
func TestPlainKmanSignsInToTheOpenIncident(t *testing.T) {
	in, _ := withIncident(t)
	in.withDashboard(t)
	if out := in.plainKman(t, true, cli.StatusOptions{}); !strings.Contains(out, "?next=%2Fui%2Fincidents%2F1\n") {
		t.Errorf("the link does not go to the incident:\n%s", out)
	}
}

// With a dashboard, each next step is taken there, on its page, and the
// terminal's way to take it is underneath.
func TestWithADashboardTheNextStepIsThere(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	in.withDashboard(t)
	want := func(next, other string) {
		t.Helper()
		out := in.summaryOf(t, nil, true)
		if lines := "\nNext: " + next + "\n  " + other + "\n"; !strings.Contains(out, lines) {
			t.Errorf("want:%sin:\n%s", lines, out)
		}
	}
	want("kman dashboard --next /ui/upstreams/new",
		"Add an upstream there, or in the terminal: kman upstream add openai --preset openai")

	var u admin.Upstream
	in.kmanJSON(t, &u, "upstream", "add", "openai", "--preset", "openai", "--no-credential")
	want("kman dashboard --next /ui/upstreams/new/"+u.ID,
		"Give openai its credential there, or in the terminal: kman credential add <name> --upstream openai")

	in.kmanIn(t, secret+"\n", "credential", "add", "main", "--upstream", "openai")
	want("kman dashboard --next /ui/keys/new",
		"Create a key there, or in the terminal: kman key create my-app --upstream openai")

	in.kman(t, "key", "create", "my-app", "--upstream", "openai")
	want("kman dashboard --next /ui/alerts/new",
		"Add an alert channel there, or in the terminal: kman channel add ops --kind slack")

	in.kmanIn(t, hookURL+"\n", "channel", "add", "ops", "--kind", "slack")
	want("kman dashboard", "Watch your keys there, or in the terminal: kman key list")
}
