package cli_test

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/cli"
	"github.com/kiranscript/kman/internal/registry"
)

// summaryOf runs plain kman's summary with this environment.
func (in *install) summaryOf(t *testing.T, env map[string]string, initialised bool) string {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := cli.Status(context.Background(), cli.Env{
		Stdout: &stdout, Stderr: &stderr, Stdin: strings.NewReader(""),
		Getenv:      func(k string) string { return env[k] },
		ConfigDir:   in.configDir,
		Initialised: func() bool { return initialised },
	}, cli.StatusOptions{})
	if code != cli.ExitOK {
		t.Errorf("the summary exited %d", code)
	}
	if stderr.Len() != 0 {
		t.Errorf("the summary wrote to stderr: %s", stderr.String())
	}
	return stdout.String()
}

func wantNext(t *testing.T, out, where, next string) {
	t.Helper()
	if !strings.Contains(out, where) || !strings.Contains(out, "Next: "+next+"\n") {
		t.Errorf("want %q and Next: %s, in:\n%s", where, next, out)
	}
}

func TestTheSummaryOfAMachineWithNoInstallNamesInit(t *testing.T) {
	in := newInstall(t) // no credentials file, and not initialised
	wantNext(t, in.summaryOf(t, nil, false), "not initialised", "kman init")
}

func TestTheSummaryOfAnInstallThatIsNotRunningNamesServe(t *testing.T) {
	url := "http://" + closedPort(t)
	for name, tc := range map[string]struct {
		env         map[string]string
		initialised bool
		loggedIn    bool
	}{
		"init done, no token saved": {map[string]string{cli.URLEnv: url}, true, false},
		"token saved":               {nil, true, true},
		"environment says where":    {map[string]string{cli.URLEnv: url, cli.TokenEnv: "kma_any-token"}, false, false},
		"a URL and no install here": {map[string]string{cli.URLEnv: url}, false, false},
	} {
		t.Run(name, func(t *testing.T) {
			in := newInstall(t)
			if tc.loggedIn {
				if err := cli.SaveCredentials(in.credentials(), url, in.owner); err != nil {
					t.Fatal(err)
				}
			}
			wantNext(t, in.summaryOf(t, tc.env, tc.initialised), "not running", "kman serve")
		})
	}
}

func TestTheSummaryOfARunningInstallWithoutAGoodTokenNamesLogin(t *testing.T) {
	in := newInstall(t)
	out := in.summaryOf(t, map[string]string{cli.URLEnv: in.url}, true)
	wantNext(t, out, "no admin token", "kman login --admin-url "+in.url)

	out = in.summaryOf(t, map[string]string{cli.URLEnv: in.url, cli.TokenEnv: "kma_not-a-real-token"}, true)
	wantNext(t, out, "refuses the token", "kman login --admin-url "+in.url)
}

func TestTheSummaryWalksTheStagesOfARunningInstall(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	wantNext(t, in.summaryOf(t, nil, true), "no upstream", "kman upstream add openai --preset openai")

	in.kmanIn(t, "", "upstream", "add", "openai", "--preset", "openai", "--no-credential")
	wantNext(t, in.summaryOf(t, nil, true), "no upstream has a credential", "kman credential add <name> --upstream openai")

	in.kmanIn(t, secret+"\n", "credential", "add", "main", "--upstream", "openai")
	wantNext(t, in.summaryOf(t, nil, true), "no key that works", "kman key create my-app --upstream openai")

	in.kman(t, "key", "create", "my-app", "--upstream", "openai")
	// Ready, and still telling nobody: the next command is a channel.
	wantNext(t, in.summaryOf(t, nil, true), "kman is ready: 1 working key on 1 upstream.\nNo alert channel: kman will not tell you about a leak.",
		"kman channel add ops --kind slack")

	in.kmanIn(t, "https://hooks.slack.test/services/T000\n", "channel", "add", "ops", "--kind", "slack")
	out := in.summaryOf(t, nil, true)
	wantNext(t, out, "kman is ready: 1 working key on 1 upstream.", "kman key list")
	if strings.Contains(out, "No alert channel") {
		t.Errorf("a channel exists:\n%s", out)
	}
}

func TestOnlyAWorkingKeyMakesAnInstallReady(t *testing.T) {
	in := withOpenAI(t)
	var disabled, revoked admin.CreatedKey
	in.kmanJSON(t, &disabled, "key", "create", "off", "--upstream", "openai")
	in.kmanJSON(t, &revoked, "key", "create", "gone", "--upstream", "openai")
	in.kman(t, "key", "disable", disabled.Key.ID)
	in.kman(t, "key", "revoke", revoked.Key.ID)
	in.sqlExec(t, `INSERT INTO virtual_keys (key_id, credential_id, kind, status, policy_version, expires_at, created_at, generation)
		SELECT 'expired1', id, 'standard', 'active', 1, 1, 0, 1 FROM credentials`)
	wantNext(t, in.summaryOf(t, nil, true), "no key that works", "kman key create my-app --upstream openai")
}

func TestTheSummarySaysWhenAPresetIsNewer(t *testing.T) {
	old := registry.Preset{Name: "acme", Version: 1, Spec: registry.Spec{Profile: registry.ProfileGeneric, Host: "api.acme.test", Port: 443, TLS: true,
		Paths: []string{"* /**"}, Auth: registry.Auth{Style: registry.AuthHeader, Header: "Authorization: Bearer {key}"}}}
	in := newInstallWith(t, []registry.Preset{old}).loggedIn(t)
	in.kmanIn(t, "", "upstream", "add", "acme", "--preset", "acme", "--no-credential")
	out := in.summaryOf(t, nil, true)
	if strings.Contains(out, "newer preset") {
		t.Errorf("a preset that is current is reported:\n%s", out)
	}
	newer := old
	newer.Version = 2
	in.upgrade(t, []registry.Preset{newer})
	out = in.summaryOf(t, nil, true)
	if !strings.Contains(out, "kman upstream sync acme") {
		t.Errorf("no sync hint in:\n%s", out)
	}
}

func TestTheSummaryShowsThePriceDataAtEveryStage(t *testing.T) {
	in := newInstall(t)
	if out := in.status(t, admin.PriceDataStatus{AgeDays: 2}); !strings.Contains(out, "2 days old") {
		t.Errorf("no install: no age of the local price data in:\n%s", out)
	}
	in.loggedIn(t)
	if out := in.summaryOf(t, nil, true); !strings.Contains(out, fmt.Sprintf("%d days old", 3)) {
		t.Errorf("running: no age of the server's price data in:\n%s", out)
	}
}

// SPEC §12: the summary always shows how old the binary is, with the install at
// any stage and whether or not a server answers.
func TestTheSummaryAlwaysShowsHowOldTheBinaryIs(t *testing.T) {
	built := time.Date(2026, 11, 1, 9, 30, 0, 0, time.UTC)
	run := func(in *install, binary func() (time.Time, int, bool), initialised bool) string {
		var stdout bytes.Buffer
		cli.Status(context.Background(), cli.Env{
			Stdout: &stdout, Stderr: &bytes.Buffer{}, Stdin: strings.NewReader(""),
			Getenv:      func(string) string { return "" },
			ConfigDir:   in.configDir,
			Initialised: func() bool { return initialised },
			BinaryAge:   binary,
		}, cli.StatusOptions{})
		return stdout.String()
	}
	known := func() (time.Time, int, bool) { return built, 4, true }
	unknown := func() (time.Time, int, bool) { return time.Time{}, 0, false }

	in := newInstall(t)
	if out := run(in, known, false); !strings.Contains(out, "This kman binary was built 2026-11-01, 4 days old.\n") {
		t.Errorf("no install: no age of the binary in:\n%s", out)
	}
	in.loggedIn(t)
	if out := run(in, known, true); !strings.Contains(out, "This kman binary was built 2026-11-01, 4 days old.\n") {
		t.Errorf("running: no age of the binary in:\n%s", out)
	}
	if out := run(in, unknown, true); !strings.Contains(out, "This kman binary carries no build date, so its age is unknown.\n") {
		t.Errorf("an unstamped binary is not said to be unstamped:\n%s", out)
	}
	if out := run(in, nil, true); !strings.Contains(out, "age is unknown") {
		t.Errorf("a caller that can't say gets no line:\n%s", out)
	}
}

// A command that needs the server, run before kman init, names kman init, as
// plain kman does: the #164 walkthrough started at kman dashboard on a fresh
// machine and was sent to kman login --admin-url <url>, for a URL that did
// not exist yet.
func TestACommandBeforeInitNamesInit(t *testing.T) {
	for _, args := range [][]string{{"dashboard", "--print-link"}, {"key", "list"}} {
		t.Run(args[0], func(t *testing.T) {
			in := newInstall(t)
			var stdout, stderr bytes.Buffer
			code := cli.Run(context.Background(), args, cli.Env{
				Stdout: &stdout, Stderr: &stderr, Stdin: strings.NewReader(""),
				Getenv:      func(string) string { return "" },
				ConfigDir:   in.configDir,
				Initialised: func() bool { return false },
			})
			if code == cli.ExitOK {
				t.Fatal("it ran with no install")
			}
			if out := stderr.String(); !strings.Contains(out, "not initialised") || !strings.Contains(out, "Next: kman init") {
				t.Errorf("before kman init, it says:\n%s", out)
			}
		})
	}
}
