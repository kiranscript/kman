package cli_test

import (
	"bufio"
	"context"
	"encoding/json"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/cli"
)

func TestAuditListsEntriesWithTheirActor(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	in.kman(t, "admin-token", "create", "ci")
	out := in.kman(t, "audit")
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 3 {
		t.Fatalf("audit printed:\n%s\nwant a header and two entries", out)
	}
	for i, want := range [][]string{{"system:init", "admin_token.create", "admin_token/owner"}, {"owner", "admin_token.create", "admin_token/ci"}} {
		f := strings.Fields(lines[i+1])
		for _, w := range want {
			if !contains(f, w) {
				t.Errorf("line %q lacks %q", lines[i+1], w)
			}
		}
	}
	var page admin.AuditPage
	in.kmanJSON(t, &page, "audit")
	if len(page.Entries) != 2 || page.Entries[1].Actor != "owner" {
		t.Errorf("audit --json = %+v", page)
	}
	in.kmanJSON(t, &page, "audit", "--limit", "1")
	if len(page.Entries) != 1 || page.Entries[0].TargetID != "ci" || !page.More {
		t.Errorf("audit --limit 1 --json = %+v, want the newest and more", page)
	}
}

func TestAuditExportWritesEveryEntryAsJSONLines(t *testing.T) {
	defer cli.SetExportPage(2)()
	in := newInstall(t).loggedIn(t)
	for _, name := range []string{"a", "b", "c", "d"} {
		in.kman(t, "admin-token", "create", name)
	}
	for _, args := range [][]string{{"audit", "export"}, {"audit", "export", "--json"}} {
		out := in.kman(t, args...)
		var targets []string
		sc := bufio.NewScanner(strings.NewReader(out))
		for sc.Scan() {
			var e admin.AuditEntry
			if err := json.Unmarshal(sc.Bytes(), &e); err != nil {
				t.Fatalf("line %q: %v", sc.Text(), err)
			}
			if e.Actor == "" {
				t.Errorf("entry %d has no actor", e.ID)
			}
			targets = append(targets, e.TargetID)
		}
		if strings.Join(targets, " ") != "owner a b c d" {
			t.Errorf("%v exported %v, want owner a b c d", args, targets)
		}
	}
	out := in.kman(t, "audit", "export", "--after", "3")
	if n := strings.Count(out, "\n"); n != 2 {
		t.Errorf("export --after 3 wrote %d entries, want 2", n)
	}
}

func TestAuditNarrowsByActorAndActionAndPagesBack(t *testing.T) {
	in := newInstall(t).loggedIn(t)
	for _, name := range []string{"a", "b", "c"} {
		in.kman(t, "admin-token", "create", name) // entries 2, 3 and 4
	}
	in.kman(t, "admin-token", "revoke", "a") // entry 5
	targets := func(args ...string) (string, bool) {
		t.Helper()
		var page admin.AuditPage
		in.kmanJSON(t, &page, append([]string{"audit"}, args...)...)
		var got []string
		for _, e := range page.Entries {
			got = append(got, e.TargetID)
		}
		return strings.Join(got, " "), page.More
	}
	for _, c := range []struct {
		args []string
		want string
		more bool
	}{
		{[]string{"--actor", "owner"}, "a b c a", false},
		{[]string{"--actor", "system:init"}, "owner", false},
		{[]string{"--action", "admin_token.revoke"}, "a", false},
		{[]string{"--actor", "system:init", "--action", "admin_token.revoke"}, "", false},
		{[]string{"--before", "4", "--limit", "2"}, "a b", true},
	} {
		if got, more := targets(c.args...); got != c.want || more != c.more {
			t.Errorf("audit %v: %q (more %v), want %q (more %v)", c.args, got, more, c.want, c.more)
		}
	}
	// The hint under a narrowed page names the command that lists the page before.
	r := in.run(t, nil, "", "audit", "--actor", "owner", "--limit", "2")
	if !strings.Contains(r.stderr, "kman audit --before 4 --actor owner") {
		t.Errorf("the hint for older entries is %q", r.stderr)
	}
	if r := in.run(t, nil, "", "audit", "--actor", "nobody"); r.code != 0 || !strings.Contains(r.stdout, "No audit entries match.") {
		t.Errorf("nothing to list: exit %d, %q", r.code, r.stdout)
	}
	if r := in.run(t, nil, "", "audit", "--follow", "--before", "4"); r.code != 1 || !strings.Contains(r.stderr, "--before") {
		t.Errorf("--follow with --before: exit %d, %q", r.code, r.stderr)
	}
}

func TestAuditFollowPrintsRecentEntriesThenEachNewOne(t *testing.T) {
	// More new entries than one page holds are all printed.
	defer cli.SetExportPage(2)()
	in := newInstall(t).loggedIn(t)
	in.kman(t, "admin-token", "create", "older")
	in.kman(t, "admin-token", "create", "recent")
	follow := func(args ...string) (*syncBuffer, func(string), func() int) {
		ctx, cancel := context.WithCancel(t.Context())
		stdout, stderr := &syncBuffer{}, &syncBuffer{}
		env := in.env(nil, "", stdout, stderr)
		env.FollowEvery = time.Millisecond
		done := make(chan int, 1)
		go func() { done <- cli.Run(ctx, append([]string{"audit", "--follow"}, args...), env) }()
		stop := func() int { cancel(); return <-done }
		t.Cleanup(cancel)
		wait := func(want string) {
			t.Helper()
			start := time.Now()
			for !strings.Contains(stdout.String(), want) {
				if time.Since(start) > 10*time.Second {
					t.Fatalf("did not print %q:\n%s%s", want, stdout.String(), stderr.String())
				}
				runtime.Gosched()
			}
		}
		return stdout, wait, stop
	}

	all, wait, stop := follow("--limit", "1")
	wait("admin_token/recent")
	for _, name := range []string{"x", "y", "z"} {
		in.kman(t, "admin-token", "create", name)
	}
	wait("admin_token/z")
	if code := stop(); code != cli.ExitOK {
		t.Errorf("interrupted: exit %d", code)
	}
	var targets []string
	for _, line := range strings.Split(strings.TrimSpace(all.String()), "\n") {
		f := strings.Fields(line)
		targets = append(targets, strings.TrimPrefix(f[len(f)-1], "admin_token/"))
		if !contains(f, "owner") || !contains(f, "admin_token.create") {
			t.Errorf("line %q lacks the actor or the action", line)
		}
	}
	if got := strings.Join(targets, " "); got != "recent x y z" {
		t.Errorf("follow printed %q, want recent x y z, each once", got)
	}

	// The filters hold for what arrives too, and --json is an entry a line.
	revoked, wait, stop := follow("--action", "admin_token.revoke", "--json")
	in.kman(t, "admin-token", "create", "w")
	in.kman(t, "admin-token", "revoke", "x")
	wait(`"target_id":"x"`)
	stop()
	var e admin.AuditEntry
	if err := json.Unmarshal([]byte(strings.TrimSpace(revoked.String())), &e); err != nil || e.Action != "admin_token.revoke" {
		t.Errorf("follow --json narrowed printed %q: %v", revoked.String(), err)
	}
}
