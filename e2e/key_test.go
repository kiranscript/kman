package e2e_test

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

var keySecret = regexp.MustCompile(`kmn_[0-9A-Za-z]{8}_[0-9A-Za-z]{49}`)

func (h *home) plain(t *testing.T) string {
	t.Helper()
	out, _ := h.mustRun(t)
	return out
}

func TestPlainKmanOpensRunningDashboardWithoutRebinding(t *testing.T) {
	t.Parallel()
	notInContainer(t)
	h := installed(t)
	s := h.serve(t)
	defer stopServer(t, s)

	running := h.with("KMAN_ADMIN_URL=http://" + s.admin)
	out, _ := running.mustRun(t)
	if !strings.Contains(out, "kman.localhost") || !strings.Contains(out, "/ui/") {
		t.Errorf("plain kman while running should print dashboard URL, got:\n%s", out)
	}
	if strings.Contains(out, "/ui/login/") {
		t.Errorf("plain kman should not print a legacy login token link:\n%s", out)
	}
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
