package dashboard

// The commands the feed and the audit log show list what the page lists
// (ADR 0004). Neither page changes anything, so neither has a command case.

import (
	"context"
	"io"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/cli"
)

// listed runs a shown command and returns the lines it printed, without a
// header. One that follows is interrupted once it has printed atLeast lines.
func (d *live) listed(t *testing.T, line string, atLeast int) []string {
	t.Helper()
	ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
	defer stop()
	var mu lockedLog
	done := make(chan int, 1)
	env := map[string]string{"KMAN_ADMIN_URL": "http://" + d.addr, "KMAN_ADMIN_TOKEN": d.owner}
	args := append(shellSplit(t, line)[1:], "--config-dir", t.TempDir())
	go func() {
		done <- cli.Run(ctx, args, cli.Env{Stdin: strings.NewReader(""), Stdout: &mu, Stderr: io.Discard, Getenv: func(name string) string { return env[name] }})
	}()
	follows := strings.Contains(line, "--follow")
	printed := func() []string {
		var out []string
		for _, l := range strings.Split(mu.String(), "\n") {
			// A table ends with notes after a blank line.
			if l == "" && !follows && len(out) > 0 {
				break
			}
			if l != "" && !strings.HasPrefix(l, "TIME ") && !strings.HasPrefix(l, "ID ") {
				out = append(out, l)
			}
		}
		return out
	}
	for follows && len(printed()) < atLeast && ctx.Err() == nil {
		select {
		case code := <-done:
			t.Fatalf("%s ended by itself: exit %d", line, code)
		default:
			runtime.Gosched()
		}
	}
	if follows {
		stop()
	}
	if code := <-done; code != cli.ExitOK {
		t.Fatalf("%s: exit %d", line, code)
	}
	return printed()
}

func TestTheCommandsOfTheFeedAndTheLogListWhatTheyShow(t *testing.T) {
	d := serveDashboard(t)
	k := aFeed(d)
	o := d.operator()
	for _, path := range []string{"/ui/feed/outcome/refused", "/ui/feed/outcome/forwarded", "/ui/feed/key/" + k.key} {
		pane := paneOf(o.get(path).body)
		rows := entriesOf(pane)
		commands := shownCommandCode.FindAllStringSubmatch(pane, -1)
		// The one under the table lists the stored requests.
		older := commands[len(commands)-1][1]
		if got := d.listed(t, older, 0); len(got) != len(rows) {
			t.Errorf("%s: %s lists %d requests, the page %d:\n%s", path, older, len(got), len(rows), strings.Join(got, "\n"))
		}
		follow := shownCommand(pane)
		if got := d.listed(t, follow, len(rows)); len(got) != len(rows) {
			t.Errorf("%s: %s begins with %d requests, the page %d", path, follow, len(got), len(rows))
		}
	}
	for _, path := range []string{"/ui/audit", "/ui/audit/system/detect", "/ui/audit/action/key.create", "/ui/audit/actor/owner/before/5"} {
		pane := paneOf(o.get(path).body)
		var want []string
		for _, row := range entryRows(pane) {
			_, id, _ := strings.Cut(row, `data-row="`)
			id, _, _ = strings.Cut(id, `"`)
			want = append([]string{id}, want...) // the command lists the oldest first
		}
		command := shownCommand(pane)
		var got []string
		for _, line := range d.listed(t, command, len(want)) {
			id := strings.Fields(line)[0]
			if _, err := strconv.Atoi(id); err == nil {
				got = append(got, id)
			}
		}
		// A page begins with more entries than the command does by default.
		if len(got) == 0 || len(got) > len(want) || strings.Join(got, " ") != strings.Join(want[len(want)-len(got):], " ") {
			t.Errorf("%s: %s lists %v, the page %v", path, command, got, want)
		}
	}
}
