package e2e_test

import (
	"database/sql"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	_ "modernc.org/sqlite"
)

func TestAnUpstreamFromAPresetSurvivesARestart(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)

	added := api.mustAddOpenAI(t, sentinel)
	if added.Host != "api.openai.com" {
		t.Errorf("AddUpstream host = %q, want api.openai.com", added.Host)
	}
	u := api.mustGetUpstream(t, "openai")
	if u.Preset != "openai" || u.PresetVersion != 1 || u.Host != "api.openai.com" || len(u.Credentials) != 1 || u.Credentials[0].Last4 != "WXYZ" {
		t.Errorf("GetUpstream(openai) = %+v", u)
	}

	stopServer(t, s)
	restarted := h.serve(t)
	api = h.adminClient(t, restarted)
	if got := api.mustGetUpstream(t, "openai"); got.Host != u.Host || len(got.Credentials) != 1 || got.Credentials[0].ID != u.Credentials[0].ID {
		t.Errorf("after a restart, GetUpstream(openai) = %+v", got)
	}
}

func TestACredentialReachesNoOutputOfTheRealBinary(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)

	var seen strings.Builder
	status, _, raw, err := api.doRaw(t.Context(), "POST", "/upstreams", nil, admin.AddUpstreamRequest{
		Name:       "openai",
		Preset:     "openai",
		Credential: &admin.NewCredential{Secret: sentinel},
	})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("POST /upstreams = %d, %v (%s)", status, err, raw)
	}
	seen.Write(raw)

	for _, path := range []string{"/upstreams", "/upstreams/openai", "/audit"} {
		st, _, body, err := api.doRaw(t.Context(), "GET", path, nil, nil)
		if err != nil || st != http.StatusOK {
			t.Fatalf("GET %s = %d, %v (%s)", path, st, err, body)
		}
		seen.Write(body)
	}
	st, _, errBody, err := api.doRaw(t.Context(), "POST", "/credentials", nil, admin.AddCredentialRequest{
		Name:     "Bad Name",
		Upstream: "openai",
		Secret:   sentinel,
	})
	if err != nil || st != http.StatusBadRequest {
		t.Fatalf("POST /credentials invalid name = %d, %v (%s)", st, err, errBody)
	}
	seen.Write(errBody)
	stopServer(t, s)

	if strings.Contains(seen.String(), sentinel) {
		t.Errorf("the admin API returned the credential:\n%s", seen.String())
	}
	if strings.Contains(s.logs.String(), sentinel) {
		t.Errorf("the server logged the credential:\n%s", s.logs)
	}
	files, err := filepath.Glob(filepath.Join(h.dataDir(), "kman.db*"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no database files: %v", err)
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), sentinel) {
			t.Errorf("%s holds the credential in the clear", f)
		}
	}
}

func TestServeRefusesACredentialThatDoesNotDecrypt(t *testing.T) {
	t.Parallel()
	h, s, api := serveWithAdmin(t)
	id := api.mustAddOpenAI(t, sentinel).Credentials[0].ID
	stopServer(t, s)

	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(h.dataDir(), "kman.db")))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`UPDATE credentials SET ciphertext = x'00112233' WHERE id = ?`, id); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	h.refused(t, id)
}
