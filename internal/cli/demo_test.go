package cli_test

import (
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/cli"
)

// The demo's install is reached by --config-dir, whatever the shell of the person
// who runs the command holds: a command copied from the demo's dashboard must
// never reach an install of theirs.
func TestACommandForTheDemosInstallIgnoresTheEnvironmentsAdminSettings(t *testing.T) {
	in := newInstall(t)
	if err := cli.SaveDemoCredentials(in.credentials(), in.url, in.owner); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{cli.URLEnv: "http://127.0.0.1:1", cli.TokenEnv: "kma_a_real_install"}
	r := in.run(t, env, "", "admin-token", "list")
	if r.code != 0 {
		t.Fatalf("the demo's command did not reach the demo, as the environment took over: %d\n%s%s", r.code, r.stdout, r.stderr)
	}
	if !strings.Contains(r.stderr, "DEMO") {
		t.Errorf("a command for the demo does not say so:\n%s", r.stderr)
	}
	if strings.Contains(r.stdout, "DEMO") {
		t.Errorf("the banner is in the output a script reads:\n%s", r.stdout)
	}
}

func TestACommandForARealInstallStillTakesTheEnvironment(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	env := map[string]string{cli.URLEnv: "http://127.0.0.1:1"}
	if r := in.run(t, env, "", "admin-token", "list"); r.code == 0 {
		t.Error("the environment no longer overrides the credentials file")
	}
	if r := in.run(t, nil, "", "admin-token", "list"); strings.Contains(r.stderr, "DEMO") {
		t.Errorf("a real install is bannered as the demo:\n%s", r.stderr)
	}
}

func TestTheDemosDashboardCommandSaysItIsTheDemo(t *testing.T) {
	in := newInstall(t)
	if err := cli.SaveDemoCredentials(in.credentials(), in.url, in.owner); err != nil {
		t.Fatal(err)
	}
	// The install behind in.url serves no dashboard, so the command fails after it
	// has connected: it still says whose install it reached.
	r := in.run(t, nil, "", "dashboard", "--print-link")
	if !strings.Contains(r.stderr, "DEMO") {
		t.Errorf("kman dashboard for the demo does not say it is one:\n%s", r.stderr)
	}
}
