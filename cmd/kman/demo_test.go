package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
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
	s, _, _ := testSys(t, nil)
	in := &initRun{sys: s, configDir: config, dataDir: data, opts: vaultOptionsAllowDebug()}
	if err := in.run(); err != nil {
		t.Fatalf("initRun failed: %v", err)
	}
	before, err := os.ReadFile(filepath.Join(config, configFile))
	if err != nil {
		t.Fatal(err)
	}

	s, stdout, stderr := testSys(t, nil)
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
				cancel()
				<-done
				t.Fatalf("kman demo printed a legacy login token URL instead of /ui/: %s", strings.TrimSpace(line))
			}
			if strings.Contains(line, "kman.localhost") && strings.Contains(line, "/ui/") {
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
	if !strings.HasSuffix(link, "/ui/") {
		t.Errorf("the link %q does not open /ui/ directly", link)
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
func TestDemoHoldsTheIncidentsKmanRaisesAndNoOther(t *testing.T) {
	demoTemp(t)
	link, stop, _, _ := startDemo(t, nil)
	defer stop()

	u, err := url.Parse(link)
	if err != nil {
		t.Fatalf("parse demo link %q: %v", link, err)
	}
	jar, _ := cookiejar.New(nil)
	dialAddr := net.JoinHostPort("127.0.0.1", u.Port())
	client := &http.Client{
		Jar: jar,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: func(dctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(dctx, network, dialAddr)
			},
		},
	}
	origin := u.Scheme + "://" + u.Host
	demoResp, err := client.Post(origin+"/ui/api/auth/demo", "application/json", nil)
	if err != nil {
		t.Fatalf("POST /ui/api/auth/demo: %v", err)
	}
	demoBody, _ := io.ReadAll(demoResp.Body)
	demoResp.Body.Close()
	if demoResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /ui/api/auth/demo = %d: %s", demoResp.StatusCode, demoBody)
	}

	incResp, err := client.Get(origin + "/ui/api/v1/incidents?open=true")
	if err != nil {
		t.Fatalf("GET /ui/api/v1/incidents: %v", err)
	}
	incBody, _ := io.ReadAll(incResp.Body)
	incResp.Body.Close()
	if incResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/v1/incidents = %d: %s", incResp.StatusCode, incBody)
	}
	var list struct {
		Incidents []struct {
			KeyName  string    `json:"key_name"`
			Severity string    `json:"severity"`
			Rules    []string  `json:"rules"`
			Opened   time.Time `json:"opened_at"`
		} `json:"incidents"`
	}
	if err := json.Unmarshal(incBody, &list); err != nil {
		t.Fatalf("%v:\n%s", err, incBody)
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

func TestDemoDashboardSupportsReactAutoLoginAndNoOpen(t *testing.T) {
	demoTemp(t)
	s, stdout, stderr := testSys(t, nil)
	s.now = time.Now
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan int, 1)
	go func() { done <- run(ctx, []string{"demo", "--no-open"}, s) }()
	var exited bool
	defer func() {
		cancel()
		if !exited {
			<-done
		}
	}()

	var link string
	deadline := time.After(60 * time.Second)
	for link == "" {
		select {
		case code := <-done:
			exited = true
			t.Fatalf("kman demo --no-open exited %d:\n%s%s", code, stdout, stderr)
		case <-deadline:
			t.Fatalf("kman demo --no-open printed no link:\n%s%s", stdout, stderr)
		case <-time.After(100 * time.Millisecond):
		}
		for _, line := range strings.Split(stdout.String(), "\n") {
			if strings.Contains(line, "/ui/login/") {
				t.Fatalf("kman demo --no-open printed a legacy login token URL: %s", line)
			}
			if strings.Contains(line, "kman.localhost") && strings.Contains(line, "/ui/") {
				link = strings.TrimSpace(line)
				break
			}
		}
	}

	u, err := url.Parse(link)
	if err != nil {
		t.Fatalf("parse demo link %q: %v", link, err)
	}
	jar, _ := cookiejar.New(nil)
	dialAddr := net.JoinHostPort("127.0.0.1", u.Port())
	client := &http.Client{
		Jar: jar,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: func(dctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(dctx, network, dialAddr)
			},
		},
	}

	origin := u.Scheme + "://" + u.Host
	resp, err := client.Get(origin + "/ui/api/auth/status")
	if err != nil {
		t.Fatalf("GET auth status: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET auth status = %d: %s", resp.StatusCode, body)
	}
	var st struct {
		NeedsSetup    bool `json:"needs_setup"`
		Authenticated bool `json:"authenticated"`
		Demo          bool `json:"demo"`
	}
	if err := json.Unmarshal(body, &st); err != nil {
		t.Fatalf("decode auth status: %v (%s)", err, body)
	}
	if !st.Demo || st.NeedsSetup || st.Authenticated {
		t.Fatalf("unexpected demo auth status = %+v (want demo=true needs_setup=false authenticated=false)", st)
	}

	// Verify /ui/ is served by the React SPA mode (either built dist or 503 with React-specific message, NOT legacy templ login form).
	uiResp, err := client.Get(origin + "/ui/")
	if err != nil {
		t.Fatalf("GET /ui/: %v", err)
	}
	uiBody, _ := io.ReadAll(uiResp.Body)
	uiResp.Body.Close()
	if uiResp.StatusCode != http.StatusOK && !(uiResp.StatusCode == http.StatusServiceUnavailable && strings.Contains(string(uiBody), "Dashboard assets are not built")) {
		t.Fatalf("GET /ui/ status = %d: %s", uiResp.StatusCode, uiBody)
	}

	demoResp, err := client.Post(origin+"/ui/api/auth/demo", "application/json", nil)
	if err != nil {
		t.Fatalf("POST /ui/api/auth/demo: %v", err)
	}
	demoBody, _ := io.ReadAll(demoResp.Body)
	demoResp.Body.Close()
	if demoResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /ui/api/auth/demo = %d: %s", demoResp.StatusCode, demoBody)
	}

	incResp, err := client.Get(origin + "/ui/api/v1/incidents?open=true")
	if err != nil {
		t.Fatalf("GET /ui/api/v1/incidents: %v", err)
	}
	incBody, _ := io.ReadAll(incResp.Body)
	incResp.Body.Close()
	if incResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /ui/api/v1/incidents = %d: %s", incResp.StatusCode, incBody)
	}
}
