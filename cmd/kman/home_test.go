package main

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

const (
	rekeySecret  = "sk-live-rekey-sentinel-0123456789abcdef"
	deletedToken = "sk-live-rekey-deleted-0123456789abcdef"
)

// rekeyHome is an initialized test install in its own directories.
type rekeyHome struct {
	config, data string
}

func (h rekeyHome) keyFile() string { return filepath.Join(h.config, masterKeyFile) }
func (h rekeyHome) db() string      { return filepath.Join(h.data, store.FileName) }

// newRekeyHome initializes an install with optional init flags (such as
// --key-source env), answering prompts from answers, and adds an upstream with a
// live and a deleted credential sealed under the key from src.
func newRekeyHome(t *testing.T, src vault.KeySource, initArgs []string, answers ...string) rekeyHome {
	t.Helper()
	dir := t.TempDir()
	h := rekeyHome{config: filepath.Join(dir, "config"), data: filepath.Join(dir, "data")}
	s, _, _ := testSys(t, nil, answers...)
	var keySource string
	for i := 0; i+1 < len(initArgs); i++ {
		if initArgs[i] == "--key-source" {
			keySource = initArgs[i+1]
		}
	}
	in := &initRun{
		sys:       s,
		configDir: h.config,
		dataDir:   h.data,
		source:    keySource,
		opts:      vault.Options{AllowDebug: true},
	}
	if err := in.run(); err != nil {
		in.rollback()
		t.Fatalf("initRun failed: %v", err)
	}
	if src == nil {
		src = vault.FileSource(h.keyFile())
	}
	h.seed(t, src)
	return h
}

// seed adds an upstream with a live and a deleted credential.
func (h rekeyHome) seed(t *testing.T, src vault.KeySource) {
	t.Helper()
	h.withService(t, src, func(ctx context.Context, svc *admin.Service) {
		if _, err := svc.AddUpstream(ctx, admin.AddUpstreamRequest{Preset: "openai",
			Credential: &admin.NewCredential{Name: "main", Secret: admin.Secret(rekeySecret)}}); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.AddCredential(ctx, admin.AddCredentialRequest{Name: "gone", Upstream: "openai", Secret: admin.Secret(deletedToken)}); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.RemoveCredential(ctx, admin.CredentialRef{Ref: "gone"}); err != nil {
			t.Fatal(err)
		}
	})
}

// withService runs fn with an admin service over the install, unlocked with src.
func (h rekeyHome) withService(t *testing.T, src vault.KeySource, fn func(context.Context, *admin.Service)) {
	t.Helper()
	ctx := admin.WithCaller(t.Context(), admin.Caller{Actor: "owner"})
	st, v := h.unlock(t, src)
	defer st.Close()
	defer v.Close()
	s, _, _ := testSys(t, nil)
	fn(ctx, admin.New(admin.Options{Store: st, Now: s.now, Vault: v, Presets: profiles.Presets(), Apply: registry.New().Apply, NormalizePolicy: normalizePolicy(nil)}))
}

// unlock opens the store and unwraps its current data key with src, as serve does.
func (h rekeyHome) unlock(t *testing.T, src vault.KeySource) (*store.Store, *vault.Vault) {
	t.Helper()
	s, _, _ := testSys(t, nil)
	st, err := store.Open(t.Context(), store.Options{Dir: h.data, Now: s.now()})
	if err != nil {
		t.Fatal(err)
	}
	dk := h.dataKey(t, st)
	v, err := vault.Unlock(src, vault.WrappedKey{ID: dk.ID, Nonce: dk.Nonce, Wrapped: dk.Wrapped, Fingerprint: dk.KEKFingerprint}, vault.Options{AllowDebug: true})
	if err != nil {
		st.Close()
		t.Fatalf("unlock with %s: %v", src, err)
	}
	return st, v
}

func (h rekeyHome) dataKey(t *testing.T, st *store.Store) store.DataKey {
	t.Helper()
	var dk store.DataKey
	if err := st.Do(t.Context(), func(tx *store.Tx) error {
		var err error
		dk, err = tx.CurrentDataKey()
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return dk
}

// sqlExec runs statements on the database directly, going around every repo.
func (h rekeyHome) sqlExec(t *testing.T, stmts ...string) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(h.db())+"?_pragma=foreign_keys(0)")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range stmts {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
}
