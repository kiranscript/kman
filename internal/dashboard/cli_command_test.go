package dashboard

// Every action shows the kman command the admin service runs for it (SPEC M3,
// ADR 0004). Each case is done twice, on two installs seeded alike: on one by
// confirming it on the dashboard, on the other by running, with the real CLI
// against the admin API, the command its confirmation shows there. Both must
// leave the same audit log.
//
// A page's ticket appends its cases to commandCases from an init function in a
// commands_<section>_test.go of its own; the last test fails while a command in
// changingCommands has none.

import (
	"bytes"
	"encoding/json"
	"html"
	"io"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/cli"
)

type commandCase struct {
	name string
	// calls is the admin command the action runs.
	calls string
	// seed prepares an install, the same way on every one, and returns the
	// dashboard path that opens the action's confirmation.
	seed func(d *live) string
	// review, in place of seed, is for a confirmation that follows a form: it
	// returns the form's address and what is filled into it.
	review func(d *live) (string, url.Values)
	// typed is what the operator fills into the confirmation, name by name, and
	// input what is typed at the command's prompt.
	typed []string
	input string
	// left, for an action the audit log does not record, is what it leaves
	// elsewhere, which must then be the same.
	left func(d *live) []string
}

var commandCases []commandCase

// shellSplit reads a command line as a POSIX shell does, as far as kman quotes
// one: words, and single quotes.
func shellSplit(t *testing.T, line string) []string {
	t.Helper()
	var words []string
	var word strings.Builder
	quoted, inWord := false, false
	for i := 0; i < len(line); i++ {
		switch c := line[i]; {
		case c == '\'':
			quoted, inWord = !quoted, true
		case c == '\\' && !quoted && i+1 < len(line):
			i++
			word.WriteByte(line[i])
			inWord = true
		case c == ' ' && !quoted:
			if inWord {
				words = append(words, word.String())
				word.Reset()
				inWord = false
			}
		default:
			word.WriteByte(c)
			inWord = true
		}
	}
	if quoted {
		t.Fatalf("an unclosed quote: %s", line)
	}
	if inWord {
		words = append(words, word.String())
	}
	return words
}

// runShown runs a command line as the operator who is signed in would.
func (d *live) runShown(t *testing.T, line, input string) {
	t.Helper()
	words := shellSplit(t, line)
	if len(words) == 0 || words[0] != "kman" {
		t.Fatalf("not a kman command: %s", line)
	}
	env := map[string]string{"KMAN_ADMIN_URL": "http://" + d.addr, "KMAN_ADMIN_TOKEN": d.owner}
	var said bytes.Buffer
	code := cli.Run(t.Context(), append(words[1:], "--config-dir", t.TempDir()), cli.Env{
		Stdin: strings.NewReader(input), Stdout: io.Discard, Stderr: &said, Getenv: func(name string) string { return env[name] }})
	if code != cli.ExitOK {
		t.Fatalf("%s: exit %d: %s", line, code, said.String())
	}
}

var channelIDs = regexp.MustCompile(`\bch_[0-9A-Za-z]{12}\b`)

var timestamps = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)`)

// auditSince is what the audit log gained, with what differs between two
// installs seeded alike (ids and times) written by what it stands for.
func (d *live) auditSince(t *testing.T, from int) []string {
	t.Helper()
	ctx := d.asOwner(t.Context())
	page, err := d.svc.Audit(ctx, admin.AuditQuery{Limit: 1000})
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	upstreams, err := d.svc.ListUpstreams(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, u := range upstreams.Upstreams {
		ids = append(ids, u.ID, "upstream:"+u.Name)
		for _, c := range u.Credentials {
			ids = append(ids, c.ID, "credential:"+c.Name)
		}
	}
	keys, err := d.svc.ListKeys(ctx, admin.KeyQuery{})
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range keys.Keys {
		ids = append(ids, k.ID, "key:"+k.Name)
	}
	canaries, err := d.svc.ListCanaries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range canaries.Canaries {
		ids = append(ids, c.ID, "canary:"+c.Name)
	}
	named := strings.NewReplacer(ids...)
	var out []string
	for _, e := range page.Entries[from:] {
		e.ID = 0
		raw, err := json.Marshal(e)
		if err != nil {
			t.Fatal(err)
		}
		// A channel that was removed is no longer listed, to be named.
		out = append(out, channelIDs.ReplaceAllString(timestamps.ReplaceAllString(named.Replace(string(raw)), "<time>"), "<channel>"))
	}
	return out
}

func TestEveryActionShowsTheCommandThatDoesIt(t *testing.T) {
	for _, c := range commandCases {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			byPage, byCommand := serveDashboard(t), serveDashboard(t)
			// opens seeds an install and returns what shows it the confirmation.
			opens := func(d *live) (string, func(*signedIn) answer) {
				if c.review != nil {
					path, form := c.review(d)
					return path, func(o *signedIn) answer { return o.post(path, form) }
				}
				path := c.seed(d)
				return path, func(o *signedIn) answer { return o.get(path) }
			}
			_, onPage := opens(byPage)
			commandPath, onCommand := opens(byCommand)
			seededPage, seededCommand := len(byPage.actions()), len(byCommand.actions())

			shown := confirmationOn(onCommand(byCommand.operator()).body)
			m := shownCommandCode.FindStringSubmatch(shown)
			if m == nil {
				t.Fatalf("%s shows no command", commandPath)
			}
			byCommand.runShown(t, html.UnescapeString(m[1]), c.input)

			o := byPage.operator()
			action, form := confirmedOn(t, onPage(o).body, c.typed...)
			if got := o.post(action, form); got.status != 200 {
				t.Fatalf("POST %s: %d %s", action, got.status, readable(got.body))
			}

			want, got := byCommand.auditSince(t, seededCommand), byPage.auditSince(t, seededPage)
			// The session signed in for the page is audited; the command's is not
			// what it does.
			got = slices.DeleteFunc(got, func(e string) bool { return strings.Contains(e, `"action":"dashboard.`) })
			want = slices.DeleteFunc(want, func(e string) bool { return strings.Contains(e, `"action":"dashboard.`) })
			if c.left != nil {
				want, got = c.left(byCommand), c.left(byPage)
			}
			if len(want) == 0 {
				t.Fatalf("%s changed nothing", m[1])
			}
			// Keys made in the same millisecond are listed in the order of their ids,
			// which differ between the two: compare what was recorded, not its order.
			slices.Sort(got)
			slices.Sort(want)
			if !slices.Equal(got, want) {
				t.Errorf("%s\nleft\n%s\nbut the page left\n%s", html.UnescapeString(m[1]), strings.Join(want, "\n"), strings.Join(got, "\n"))
			}
		})
	}
}

func TestEveryChangeTheDashboardMakesHasACommandCase(t *testing.T) {
	for _, command := range changingCommands {
		if !slices.ContainsFunc(commandCases, func(c commandCase) bool { return c.calls == command }) {
			t.Errorf("nothing shows that %s is run by the command shown for it", command)
		}
	}
}
