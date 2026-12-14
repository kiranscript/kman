package e2e_test

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func TestOnlineRekeyKeepsCredentialsAndInvalidatesOldMasterKey(t *testing.T) {
	t.Parallel()
	h := installed(t)
	s := h.serve(t)
	api := h.adminClient(t, s)
	api.mustAddOpenAI(t, sentinel)
	before := api.mustGetUpstream(t, "openai")

	oldKey, err := os.ReadFile(filepath.Join(h.configDir(), "master.key"))
	if err != nil {
		t.Fatal(err)
	}

	uiClient, origin := h.uiDashSession(t, s, defaultTestOperatorPassword)
	status, raw := uiJSONPost(t, uiClient, origin, "/ui/api/system/rekey", "{}")
	if status != http.StatusOK {
		t.Fatalf("POST /ui/api/system/rekey = %d: %s", status, raw)
	}
	var rekeyRes admin.RekeyResult
	if err := json.Unmarshal(raw, &rekeyRes); err != nil || !rekeyRes.OK || rekeyRes.Secrets < 1 {
		t.Fatalf("rekey result = %+v (%v): %s", rekeyRes, err, raw)
	}

	newKey, err := os.ReadFile(filepath.Join(h.configDir(), "master.key"))
	if err != nil {
		t.Fatal(err)
	}
	if string(oldKey) == string(newKey) {
		t.Error("online rekey left master.key unchanged")
	}

	stopServer(t, s)
	// Restart with the new master key: credential still decrypts.
	restarted := h.serve(t)
	api2 := h.adminClient(t, restarted)
	if got := api2.mustGetUpstream(t, "openai"); len(got.Credentials) != 1 || got.Credentials[0].ID != before.Credentials[0].ID || got.Credentials[0].Last4 != "WXYZ" {
		t.Errorf("after rekey restart, GetUpstream(openai) = %+v", got)
	}
	stopServer(t, restarted)

	// The old key no longer starts serve.
	if err := os.WriteFile(filepath.Join(h.configDir(), "master.key"), oldKey, 0o600); err != nil {
		t.Fatal(err)
	}
	h.refused(t, "does not unwrap")
}

func TestServeRefusesWhileAnotherProcessHoldsTheDatabaseExclusively(t *testing.T) {
	t.Parallel()
	h := installed(t)
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(h.dataDir(), "kman.db"))+"?_pragma=locking_mode(EXCLUSIVE)&_txlock=immediate")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	h.refused(t, "another process holds the database")
}
