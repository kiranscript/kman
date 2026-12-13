package e2e_test

import (
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

var keySecret = regexp.MustCompile(`kmn_[0-9A-Za-z]{8}_[0-9A-Za-z]{49}`)

// plain is plain kman's output, which exits 0 at every stage.
func (h *home) plain(t *testing.T) string {
	t.Helper()
	out, _ := h.mustRun(t)
	return out
}

func wantStage(t *testing.T, out, next string) {
	t.Helper()
	if !strings.Contains(out, "Next: "+next+"\n") {
		t.Errorf("want Next: %s, in plain kman's:\n%s", next, out)
	}
}

// wantDashboardStage is a next step taken on a page of the dashboard, with the
// terminal's command for it underneath. A script's plain kman makes no sign-in
// link.
func wantDashboardStage(t *testing.T, out, next, terminal string) {
	t.Helper()
	wantStage(t, out, next)
	if !strings.Contains(out, ", or in the terminal: "+terminal+"\n") || strings.Contains(out, "/ui/login/") {
		t.Errorf("want %s underneath and no sign-in link, in plain kman's:\n%s", terminal, out)
	}
}

func TestPlainKmanNamesTheNextCommandFromNothingToReady(t *testing.T) {
	t.Parallel()
	notInContainer(t)
	h := newHome(t)
	wantStage(t, h.plain(t), "kman init")

	h.mustRun(t, "init")
	h.editConfig(t, "proxy_listen: 127.0.0.1:8080", "proxy_listen: 127.0.0.1:0")
	h.editConfig(t, "admin_listen: 127.0.0.1:8081", "admin_listen: 127.0.0.1:0")
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	nothing := "KMAN_ADMIN_URL=http://" + l.Addr().String()
	l.Close()
	wantStage(t, h.with(nothing).plain(t), "kman serve")

	s := h.serve(t)
	api := h.adminClient(t, s)
	running := h.with("KMAN_ADMIN_URL=http://" + s.admin)
	wantDashboardStage(t, running.plain(t), "kman dashboard --next /ui/upstreams/new", "kman upstream add openai --preset openai")

	api.mustAddOpenAI(t, sentinel)
	wantDashboardStage(t, running.plain(t), "kman dashboard --next /ui/keys/new", "kman key create my-app --upstream openai")

	api.mustCreateKey(t, admin.CreateKeyRequest{Name: "my-app", Upstream: "openai"})
	// With a key and no alert channel, kman says it will not tell about a leak
	// and leads with the channel (#218); a channel makes it ready.
	out := running.plain(t)
	wantDashboardStage(t, out, "kman dashboard --next /ui/alerts/new", "kman channel add ops --kind slack")
	if !strings.Contains(out, "ready") || !strings.Contains(out, "No alert channel") {
		t.Errorf("plain kman with no alert channel:\n%s", out)
	}
	if _, err := api.AddChannel(t.Context(), admin.AddChannelRequest{
		Name:        "ops",
		Kind:        "webhook",
		URL:         admin.Secret(newSink(t, 200).srv.URL + "/in/TOKEN-ops"),
		MinSeverity: "low",
	}); err != nil {
		t.Fatalf("AddChannel: %v", err)
	}
	out = running.plain(t)
	wantDashboardStage(t, out, "kman dashboard", "kman key list")
	if !strings.Contains(out, "ready") || !strings.Contains(out, "Price data generated ") || !strings.Contains(out, "usage: kman") {
		t.Errorf("plain kman at ready:\n%s", out)
	}

	stopServer(t, s)
	wantStage(t, running.plain(t), "kman serve")
}

func TestAKeySurvivesARestartAndItsSecretIsShownOnce(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)
	api.mustAddOpenAI(t, sentinel)

	created := api.mustCreateKey(t, admin.CreateKeyRequest{
		Name:       "my-app",
		Upstream:   "openai",
		TTLSeconds: ptr(int64(30 * 86400)),
		Note:       "billing",
	})
	secret := string(created.Secret)
	if !keySecret.MatchString(secret) || created.SDKEnv != "OPENAI_API_KEY" {
		t.Fatalf("CreateKey returned secret=%q sdk_env=%q", secret, created.SDKEnv)
	}
	k := api.mustKeyByName(t, "my-app")
	if k.Name != "my-app" || k.Upstream != "openai" || k.Note != "billing" {
		t.Errorf("ListKeys(name=my-app) = %+v", k)
	}
	byID := api.mustGetKey(t, k.ID)
	if byID.ID != k.ID || byID.Name != k.Name || byID.Upstream != k.Upstream || byID.Note != k.Note || !byID.ExpiresAt.Equal(k.ExpiresAt) {
		t.Errorf("GetKey(%s) = %+v, ListKeys(name=my-app) = %+v", k.ID, byID, k)
	}

	api.mustUpdateKey(t, admin.KeyUpdate{ID: k.ID, Note: ptr("moved")})
	var seen strings.Builder
	for _, path := range []string{
		"/keys",
		"/keys?name=my-app",
		"/keys/" + k.ID,
		"/audit",
	} {
		status, _, raw, err := api.doRaw(t.Context(), "GET", path, nil, nil)
		if err != nil || status != 200 {
			t.Fatalf("GET %s = %d, %v", path, status, err)
		}
		seen.Write(raw)
	}
	plainOut := h.with("KMAN_ADMIN_URL=http://" + s.admin).plain(t)
	seen.WriteString(plainOut)
	stopServer(t, s)
	seen.WriteString(s.logs.String())
	if strings.Contains(seen.String(), secret) {
		t.Errorf("the secret was shown again:\n%s", seen.String())
	}

	// After a restart, the key is still there, and the database holds no secret.
	restarted := h.serve(t)
	api = h.adminClient(t, restarted)
	if got := api.mustGetKey(t, k.ID); got.ID != k.ID || got.Note != "moved" {
		t.Errorf("after a restart, GetKey = %+v", got)
	}
	stopServer(t, restarted)
	body := secret[strings.LastIndex(secret, "_")+1:][:43] // the secret itself, without the key id or checksum
	files, err := filepath.Glob(filepath.Join(h.dataDir(), "kman.db*"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no database files: %v", err)
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), body) {
			t.Errorf("%s holds the secret", f)
		}
	}
}
