package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// demoTemp points the temporary directory at a fresh one and returns it, so a
// test can tell whether the demo left anything behind.
func demoTemp(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	t.Setenv("TMP", dir)
	t.Setenv("TEMP", dir)
	return dir
}

func entries(t *testing.T, dir string) []string {
	t.Helper()
	list, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range list {
		names = append(names, e.Name())
	}
	return names
}

// An operator who already runs kman must be able to run the demo, and the demo
// must never be pointed at what they run.
func TestDemoRefusesAnExistingConfigAndTouchesNothing(t *testing.T) {
	tmp := demoTemp(t)
	dir := t.TempDir()
	config, data := filepath.Join(dir, "config"), filepath.Join(dir, "data")
	s, stdout, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"init", "--config-dir", config, "--data-dir", data}, s); code != 0 {
		t.Fatalf("init exited %d:\n%s%s", code, stdout, stderr)
	}
	before, err := os.ReadFile(filepath.Join(config, configFile))
	if err != nil {
		t.Fatal(err)
	}

	s, stdout, stderr = testSys(t, nil)
	if code := run(t.Context(), []string{"demo", "--config-dir", config}, s); code != 1 {
		t.Fatalf("kman demo --config-dir <an install> exited %d, want 1:\n%s%s", code, stdout, stderr)
	}
	if !strings.Contains(stderr.String(), "throwaway") || !strings.Contains(stderr.String(), config) {
		t.Errorf("the refusal does not say what the demo is and which config it was pointed at:\n%s", stderr)
	}
	after, _ := os.ReadFile(filepath.Join(config, configFile))
	if string(before) != string(after) {
		t.Error("the demo changed the config it refused")
	}
	if left := entries(t, tmp); len(left) != 0 {
		t.Errorf("a refused demo left %v in the temporary directory", left)
	}
}

func TestDemoTakesNoDirectoryAtAll(t *testing.T) {
	demoTemp(t)
	s, _, stderr := testSys(t, nil)
	if code := run(t.Context(), []string{"demo", "--config-dir", t.TempDir()}, s); code != 1 || !strings.Contains(stderr.String(), "throwaway") {
		t.Errorf("kman demo --config-dir <an empty directory> exited %d:\n%s", code, stderr)
	}
	if code := run(t.Context(), []string{"demo", "extra"}, s); code != 1 {
		t.Errorf("kman demo extra exited %d, want 1", code)
	}
}

// startDemo runs kman demo with --print-link until it prints the sign-in link.
func startDemo(t *testing.T, env map[string]string) (link string, stop func() int, stdout, stderr *syncBuffer) {
	t.Helper()
	s, stdout, stderr := testSys(t, env)
	s.now = time.Now
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan int, 1)
	go func() { done <- run(ctx, []string{"demo", "--print-link"}, s) }()
	deadline := time.After(60 * time.Second)
	for {
		select {
		case code := <-done:
			t.Fatalf("kman demo exited %d before it printed a link:\n%s%s", code, stdout, stderr)
		case <-deadline:
			cancel()
			t.Fatalf("kman demo printed no link in 60 s:\n%s%s", stdout, stderr)
		case <-time.After(100 * time.Millisecond):
		}
		for _, line := range strings.Split(stdout.String(), "\n") {
			if strings.Contains(line, "/ui/login/") {
				return strings.TrimSpace(line), func() int { cancel(); return <-done }, stdout, stderr
			}
		}
	}
}

func TestDemoRunsOnItsOwnAndLeavesNothingBehind(t *testing.T) {
	tmp := demoTemp(t)
	home := t.TempDir()
	// What an operator with a real install has in their shell: none of it may
	// reach the demo.
	env := map[string]string{"HOME": home, "KMAN_ADMIN_URL": "http://127.0.0.1:1", "KMAN_ADMIN_TOKEN": "kma_real", "KMAN_MASTER_KEY": "real", "KMAN_PROXY_LISTEN": "0.0.0.0:80"}
	link, stop, stdout, stderr := startDemo(t, env)
	if !strings.Contains(link, "kman.localhost") {
		t.Errorf("the link %q is not on the dashboard's own host name", link)
	}
	if !strings.Contains(stdout.String(), "DEMO") {
		t.Errorf("the demo does not say it is one:\n%s", stdout)
	}
	if len(entries(t, tmp)) != 1 {
		t.Errorf("the demo's throwaway install is not the one new directory in the temporary directory: %v", entries(t, tmp))
	}
	if code := stop(); code != 0 {
		t.Errorf("kman demo exited %d on interrupt:\n%s%s", code, stdout, stderr)
	}
	if left := entries(t, tmp); len(left) != 0 {
		t.Errorf("the demo left %v behind", left)
	}
	if entries := entries(t, home); len(entries) != 0 {
		t.Errorf("the demo wrote to the home directory: %v", entries)
	}
}

// The demo shows what kman does, so it holds the incidents kman raises, by the
// rules it has, and nothing it only imagines.
func TestDemoHoldsTheIncidentsKmanRaisesAndNoOtherAndAnswersCommandsForIt(t *testing.T) {
	tmp := demoTemp(t)
	// A shell that holds a real install's settings: a command for the demo must not feel them.
	env := map[string]string{"HOME": t.TempDir(), "KMAN_ADMIN_URL": "http://127.0.0.1:1", "KMAN_ADMIN_TOKEN": "kma_real"}
	_, stop, _, _ := startDemo(t, nil)
	defer stop()
	dir := filepath.Join(tmp, entries(t, tmp)[0])

	s, stdout, stderr := testSys(t, env)
	if code := run(t.Context(), []string{"incidents", "--json", "--config-dir", dir}, s); code != 0 {
		t.Fatalf("kman incidents for the demo exited %d:\n%s%s", code, stdout, stderr)
	}
	if !strings.Contains(stderr.String(), "DEMO") {
		t.Errorf("a command for the demo does not say so:\n%s", stderr)
	}
	var list struct {
		Incidents []struct {
			KeyName  string    `json:"key_name"`
			Severity string    `json:"severity"`
			Rules    []string  `json:"rules"`
			Opened   time.Time `json:"opened_at"`
		} `json:"incidents"`
	}
	if err := json.Unmarshal([]byte(stdout.String()), &list); err != nil {
		t.Fatalf("%v:\n%s", err, stdout)
	}
	got := map[string][]string{}
	for _, i := range list.Incidents {
		got[i.KeyName] = i.Rules
	}
	if len(list.Incidents) != 3 || !slices.Equal(got["decoy-env"], []string{"canary"}) || !slices.Contains(got["support-bot"], "new_country") || !slices.Equal(got["report-job"], []string{"new_client"}) {
		t.Errorf("the demo's incidents are %v, want the decoy's canary, the bot's new country and the job's new client", got)
	}
	for _, i := range list.Incidents {
		for _, rule := range i.Rules {
			if !slices.Contains([]string{"canary", "new_country", "new_asn", "new_network", "new_client"}, rule) {
				t.Errorf("the demo shows the rule %q, which kman does not have", rule)
			}
		}
		if i.KeyName == "support-bot" && time.Since(i.Opened) < 12*time.Hour {
			t.Errorf("the bot's incident opened %v ago: the week of traffic is not in the past", time.Since(i.Opened))
		}
	}
}
