package admin_test

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/profiles"
	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

func TestSystemStatusReportsRuntimeInfoUnpricedModelsAndKeyGuidance(t *testing.T) {
	in := newInstall(t)
	in.proxyURL = "http://127.0.0.1:8080"

	svc := admin.New(admin.Options{
		Store:           in.store,
		Now:             func() time.Time { return in.now },
		Vault:           in.vault,
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
		ProxyURL:        func() string { return in.proxyURL },
		DashboardOrigin: func() (string, string) { return "http://kman.localhost:8081", "8081" },
		Version:         "v0.4.0",
		Commit:          "deadbeef",
		BuiltAt:         "2026-11-01T00:00:00Z",
		Demo:            true,
		KeySourceType:   "file",
		MasterKeyFile:   filepath.Join(t.TempDir(), "master.key"),
		Prices: func() admin.PriceTable {
			return admin.PriceTable{GeneratedAt: in.now, StaleAfter: 60 * 24 * time.Hour}
		},
		GeoIPStatus: func() admin.GeoIPStatus {
			updated := in.now.Add(-48 * time.Hour)
			return admin.GeoIPStatus{
				Country:     true,
				ASN:         true,
				CountryPath: "/geo/country.mmdb",
				ASNPath:     "/geo/asn.mmdb",
				UpdatedAt:   &updated,
			}
		},
		Update: func() admin.UpdateStatus {
			return admin.UpdateStatus{Enabled: true, Current: "v0.4.0", Latest: "v0.4.1", Available: true}
		},
	})

	u, err := svc.AddUpstream(as("owner"), admin.AddUpstreamRequest{
		Preset:     "openai",
		Name:       "openai",
		Credential: &admin.NewCredential{Name: "default", Secret: "sk-test-secret-0123456789"},
	})
	if err != nil {
		t.Fatal(err)
	}
	k, err := svc.CreateKey(as("owner"), admin.CreateKeyRequest{Name: "app", Upstream: u.Name})
	if err != nil {
		t.Fatal(err)
	}

	// Record a RefusedPrice event so unpriced_models picks it up.
	if err := in.store.Do(t.Context(), func(tx *store.Tx) error {
		return tx.AddEvents([]store.EventRow{{
			Time:        in.now.Add(-5 * time.Minute),
			Kind:        "blocked",
			KeyID:       k.Key.ID,
			Operation:   "POST /v1/chat/completions",
			Model:       "gpt-9-unpriced",
			Status:      402,
			BlockedCode: admin.RefusedPrice,
		}})
	}); err != nil {
		t.Fatal(err)
	}

	st, err := svc.SystemStatus(as("owner"))
	if err != nil {
		t.Fatalf("SystemStatus: %v", err)
	}
	if st.Version != "v0.4.0" || st.Commit != "deadbeef" || st.BuiltAt != "2026-11-01T00:00:00Z" {
		t.Errorf("build info = %+v", st)
	}
	if st.ProxyURL != "http://127.0.0.1:8080" || st.DashboardURL != "http://kman.localhost:8081" || !st.Demo {
		t.Errorf("urls/demo = %+v", st)
	}
	if st.KeySource != "file" || !st.CanRekeyOnline {
		t.Errorf("key source = %q, can_rekey_online = %v", st.KeySource, st.CanRekeyOnline)
	}
	if !st.GeoIP.Country || !st.GeoIP.ASN || st.GeoIP.AgeDays != 2 || st.GeoIP.CountryPath != "/geo/country.mmdb" {
		t.Errorf("geoip = %+v, want age_days=2", st.GeoIP)
	}
	if !st.Update.Available || st.Update.Latest != "v0.4.1" {
		t.Errorf("update = %+v", st)
	}
	if len(st.UnpricedModels) != 1 || st.UnpricedModels[0].Model != "gpt-9-unpriced" || st.UnpricedModels[0].Upstream != "openai" || st.UnpricedModels[0].Refused != 1 {
		t.Fatalf("unpriced_models = %+v, want [gpt-9-unpriced]", st.UnpricedModels)
	}

	i64 := func(v int64) *int64 { return &v }
	// Setting a price override removes it from unpriced_models.
	if _, err := svc.SetPriceOverride(as("owner"), admin.PriceOverrideSet{
		Model:       "gpt-9-unpriced",
		InputMicro:  i64(1000),
		OutputMicro: i64(2000),
		MaxOutput:   i64(1024),
	}); err != nil {
		t.Fatal(err)
	}
	st2, err := svc.SystemStatus(as("owner"))
	if err != nil {
		t.Fatal(err)
	}
	if len(st2.UnpricedModels) != 0 {
		t.Errorf("unpriced_models after override = %+v, want empty", st2.UnpricedModels)
	}

	// Non-file key sources are read-only with clear host guidance.
	for _, ks := range []string{"env", "systemd-creds", "passphrase"} {
		ro := admin.New(admin.Options{
			Store:         in.store,
			Now:           func() time.Time { return in.now },
			KeySourceType: ks,
		})
		s, err := ro.SystemStatus(as("owner"))
		if err != nil {
			t.Fatal(err)
		}
		if s.CanRekeyOnline || s.RekeyGuidance == "" {
			t.Errorf("%s: can_rekey=%v guidance=%q", ks, s.CanRekeyOnline, s.RekeyGuidance)
		}
	}
}

func TestUpdateGeoIPValidatesSourceCallsHookAndAudits(t *testing.T) {
	in := newInstall(t)
	var calledSource string
	svc := admin.New(admin.Options{
		Store: in.store,
		Now:   func() time.Time { return in.now },
		UpdateGeoIP: func(ctx context.Context, source string) (admin.GeoIPStatus, error) {
			calledSource = source
			updated := in.now.Add(-24 * time.Hour)
			return admin.GeoIPStatus{
				Country:     true,
				ASN:         true,
				CountryPath: "/tmp/c.mmdb",
				ASNPath:     "/tmp/a.mmdb",
				UpdatedAt:   &updated,
			}, nil
		},
	})

	if _, err := svc.UpdateGeoIP(as("operator"), admin.GeoIPUpdateRequest{Source: "ftp://bad.example/db"}); code(err) != admin.CodeInvalid {
		t.Fatalf("bad scheme err = %v, want CodeInvalid", err)
	}
	if calledSource != "" {
		t.Fatal("callback was invoked for invalid URL")
	}

	got, err := svc.UpdateGeoIP(as("operator"), admin.GeoIPUpdateRequest{Source: "http://127.0.0.1:9999/free"})
	if err != nil {
		t.Fatalf("UpdateGeoIP: %v", err)
	}
	if calledSource != "http://127.0.0.1:9999/free" || !got.Country || !got.ASN || got.AgeDays != 1 {
		t.Errorf("UpdateGeoIP = %+v, called=%q", got, calledSource)
	}
	entries, err := svc.Audit(as("owner"), admin.AuditQuery{Latest: true, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if len(entries.Entries) != 1 || entries.Entries[0].Action != "geoip.update" || entries.Entries[0].Actor != "operator" {
		t.Errorf("audit = %+v", entries.Entries)
	}
}

func TestRestoreDatabaseValidatesBeforeTouchReloadsStateAndInvalidatesSessions(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "master.key")
	mk := vault.NewMasterKey()
	defer clear(mk)
	encoded := vault.EncodeMasterKey(mk)
	defer clear(encoded)
	if err := os.WriteFile(keyPath, encoded, 0o600); err != nil {
		t.Fatal(err)
	}

	dataDir := filepath.Join(dir, "data")
	st, err := store.Open(t.Context(), store.Options{Dir: dataDir, Now: t0})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	src := vault.FileSource(keyPath)
	v, wk, err := vault.Create(src, "dek_restore01", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	if err := st.Do(t.Context(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{
			ID: wk.ID, Wrapped: wk.Wrapped, Nonce: wk.Nonce, KEKFingerprint: wk.Fingerprint, CreatedAt: t0,
		})
	}); err != nil {
		t.Fatal(err)
	}

	reg := registry.New()
	now := t0
	var reloaded bool
	svc := admin.New(admin.Options{
		Store:           st,
		Now:             func() time.Time { return now },
		Vault:           v,
		KeySource:       src,
		KeySourceType:   "file",
		MasterKeyFile:   keyPath,
		VaultOptions:    vault.Options{AllowDebug: true},
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
		Apply:           reg.Apply,
		Argon2:          admin.Argon2Params{Time: 1, Memory: 64, Threads: 1},
		ReloadMeter: func(ctx context.Context, at time.Time) error {
			reloaded = true
			return nil
		},
	})
	if _, err := svc.CreateAdminToken(as("system:init"), admin.CreateAdminTokenRequest{Name: "owner"}); err != nil {
		t.Fatal(err)
	}

	// Setup password + create active browser session BEFORE backup.
	setupTok, err := svc.CreateSetupToken(t.Context(), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	sessBefore, err := svc.CompleteSetup(t.Context(), setupTok.Token, "correct-horse-battery-staple", "curl/8", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}

	up, err := svc.AddUpstream(as("operator"), admin.AddUpstreamRequest{
		Preset:     "openai",
		Name:       "before-backup",
		Credential: &admin.NewCredential{Name: "cred-before", Secret: "sk-before-backup-0123456789"},
	})
	if err != nil {
		t.Fatal(err)
	}
	credID := up.Credentials[0].ID

	// Take backup.
	backupPath := filepath.Join(t.TempDir(), "backup.db")
	if err := st.Backup(t.Context(), backupPath); err != nil {
		t.Fatal(err)
	}

	// Make changes AFTER backup: add another upstream + login a second session.
	if _, err := svc.AddUpstream(as("operator"), admin.AddUpstreamRequest{
		Preset:     "anthropic",
		Name:       "after-backup",
		Credential: &admin.NewCredential{Name: "cred-after", Secret: "sk-after-backup-0123456789"},
	}); err != nil {
		t.Fatal(err)
	}
	sessAfter, err := svc.LoginWithPassword(t.Context(), "correct-horse-battery-staple", false, "curl/8", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}

	// 1. Refuse corrupt file without touching live DB or ending sessions.
	junk := filepath.Join(t.TempDir(), "corrupt.db")
	_ = os.WriteFile(junk, []byte("not a sqlite database"), 0o600)
	if _, err := svc.RestoreDatabase(as("operator"), junk); code(err) != admin.CodeInvalid {
		t.Fatalf("Restore corrupt = %v, want CodeInvalid", err)
	}

	// 2. Refuse backup encrypted under a different master key without touching live DB.
	otherDir := t.TempDir()
	otherKey := filepath.Join(otherDir, "other.key")
	omk := vault.NewMasterKey()
	defer clear(omk)
	_ = os.WriteFile(otherKey, vault.EncodeMasterKey(omk), 0o600)
	otherSt, err := store.Open(t.Context(), store.Options{Dir: filepath.Join(otherDir, "data"), Now: t0})
	if err != nil {
		t.Fatal(err)
	}
	defer otherSt.Close()
	ov, owk, err := vault.Create(vault.FileSource(otherKey), "dek_other", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	defer ov.Close()
	_ = otherSt.Do(t.Context(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{ID: owk.ID, Wrapped: owk.Wrapped, Nonce: owk.Nonce, KEKFingerprint: owk.Fingerprint, CreatedAt: t0})
	})
	foreignBackup := filepath.Join(t.TempDir(), "foreign.db")
	if err := otherSt.Backup(t.Context(), foreignBackup); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RestoreDatabase(as("operator"), foreignBackup); code(err) != admin.CodeInvalid {
		t.Fatalf("Restore wrong master key = %v, want CodeInvalid", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, store.FileName+".before-restore")); err == nil {
		t.Fatal("refused restore created a before-restore file")
	}
	upsNow, _ := svc.ListUpstreams(as("owner"))
	if len(upsNow.Upstreams) != 2 {
		t.Fatalf("refused restore altered upstreams: %+v", upsNow.Upstreams)
	}

	// 3. Valid restore succeeds, reloads state, revokes all sessions, closes SSE channels, audits data.restore.
	now = now.Add(time.Minute)
	res, err := svc.RestoreDatabase(as("operator"), backupPath)
	if err != nil {
		t.Fatalf("RestoreDatabase: %v", err)
	}
	if !res.OK || res.DataKeyID != "dek_restore01" || res.NeedsSetup || !reloaded {
		t.Fatalf("RestoreResult = %+v, reloaded=%v", res, reloaded)
	}
	upsAfter, _ := svc.ListUpstreams(as("owner"))
	if len(upsAfter.Upstreams) != 1 || upsAfter.Upstreams[0].Name != "before-backup" {
		t.Fatalf("upstreams after restore = %+v, want [before-backup]", upsAfter.Upstreams)
	}
	if got, ok := v.Credential(credID); !ok || string(got) != "sk-before-backup-0123456789" {
		t.Errorf("vault secret after restore = %q, %v", got, ok)
	}
	if _, err := os.Stat(filepath.Join(dataDir, store.FileName+".before-restore")); err != nil {
		t.Errorf("missing before-restore file: %v", err)
	}
	select {
	case <-sessBefore.Session.Ended():
	default:
		t.Error("sessBefore.Ended() was not closed on restore")
	}
	select {
	case <-sessAfter.Session.Ended():
	default:
		t.Error("sessAfter.Ended() was not closed on restore")
	}
	if _, err := svc.CheckBrowserSession(t.Context(), []string{sessBefore.Token}, "127.0.0.1"); err == nil {
		t.Error("pre-backup browser session survived restore")
	}
	if _, err := svc.CheckBrowserSession(t.Context(), []string{sessAfter.Token}, "127.0.0.1"); err == nil {
		t.Error("post-backup browser session survived restore")
	}
	entries, err := svc.Audit(as("owner"), admin.AuditQuery{Latest: true, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if len(entries.Entries) != 1 || entries.Entries[0].Action != "data.restore" || entries.Entries[0].Actor != "operator" {
		t.Errorf("audit = %+v, want data.restore by operator", entries.Entries)
	}
}

func TestRekeyMasterKeyOnlineFileSourceAndExternalRefusal(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "master.key")
	mk := vault.NewMasterKey()
	origRaw := append([]byte(nil), mk...)
	defer clear(mk)
	origEncoded := vault.EncodeMasterKey(mk)
	defer clear(origEncoded)
	if err := os.WriteFile(keyPath, origEncoded, 0o600); err != nil {
		t.Fatal(err)
	}
	origBytes := append([]byte(nil), origEncoded...)

	st, err := store.Open(t.Context(), store.Options{Dir: filepath.Join(dir, "data"), Now: t0})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	src := vault.FileSource(keyPath)
	v, wk, err := vault.Create(src, "dek_initial01", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	if err := st.Do(t.Context(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{
			ID: wk.ID, Wrapped: wk.Wrapped, Nonce: wk.Nonce, KEKFingerprint: wk.Fingerprint, CreatedAt: t0,
		})
	}); err != nil {
		t.Fatal(err)
	}

	svc := admin.New(admin.Options{
		Store:           st,
		Now:             func() time.Time { return t0 },
		Vault:           v,
		KeySource:       src,
		KeySourceType:   "file",
		MasterKeyFile:   keyPath,
		VaultOptions:    vault.Options{AllowDebug: true},
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
	})
	if _, err := svc.CreateAdminToken(as("system:init"), admin.CreateAdminTokenRequest{Name: "owner"}); err != nil {
		t.Fatal(err)
	}

	up, err := svc.AddUpstream(as("operator"), admin.AddUpstreamRequest{
		Preset:     "openai",
		Name:       "openai",
		Credential: &admin.NewCredential{Name: "default", Secret: "sk-rekey-cred-0123456789"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ch, err := svc.AddChannel(as("operator"), admin.AddChannelRequest{
		Name: "ops",
		Kind: "slack",
		URL:  "https://hooks.slack.com/services/T0/B0/SECRET",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Refuse external key sources with clear host instructions.
	for _, ks := range []string{"env", "systemd-creds", "passphrase"} {
		ro := admin.New(admin.Options{Store: st, Now: func() time.Time { return t0 }, Vault: v, KeySourceType: ks})
		if _, err := ro.RekeyMasterKey(as("operator")); code(err) != admin.CodeConflict {
			t.Errorf("%s: RekeyMasterKey = %v, want CodeConflict", ks, err)
		}
	}

	// Online file rekey rotates master key + DEK, reseals credentials & alert channels, and keeps vault live.
	res, err := svc.RekeyMasterKey(as("operator"))
	if err != nil {
		t.Fatalf("RekeyMasterKey: %v", err)
	}
	if !res.OK || res.DataKeyID == wk.ID || res.KEKFingerprint == wk.Fingerprint || res.Secrets != 2 {
		t.Fatalf("RekeyResult = %+v", res)
	}
	if v.DataKeyID() != res.DataKeyID {
		t.Errorf("live vault DEK = %q, want %q", v.DataKeyID(), res.DataKeyID)
	}
	newKeyBytes, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(newKeyBytes, origBytes) {
		t.Fatal("master key file was not rotated")
	}
	if runtime.GOOS != "windows" {
		if fi, err := os.Stat(keyPath); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("master key file mode = %v, %v, want 0600", fi.Mode(), err)
		}
	}
	if got, ok := v.Credential(up.Credentials[0].ID); !ok || string(got) != "sk-rekey-cred-0123456789" {
		t.Errorf("credential in live vault = %q, %v", got, ok)
	}
	if got, ok := v.Credential(ch.Channel.ID); !ok || !strings.Contains(string(got), "hooks.slack.com") {
		t.Errorf("channel in live vault = %q, %v", got, ok)
	}

	// Verify DB secrets unlock with new master key file and NOT the old key.
	var dk store.DataKey
	var secrets []store.SealedSecret
	if err := st.Do(t.Context(), func(tx *store.Tx) error {
		var err error
		dk, err = tx.CurrentDataKey()
		if err != nil {
			return err
		}
		secrets, err = tx.SealedSecrets()
		return err
	}); err != nil {
		t.Fatal(err)
	}
	reopened, err := vault.Unlock(vault.FileSource(keyPath), vault.WrappedKey{ID: dk.ID, Nonce: dk.Nonce, Wrapped: dk.Wrapped, Fingerprint: dk.KEKFingerprint}, vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatalf("Unlock with new master key file: %v", err)
	}
	defer reopened.Close()
	for _, sec := range secrets {
		if err := reopened.Put(sec.ID, vault.Sealed{DataKeyID: sec.DataKeyID, Nonce: sec.Nonce, Ciphertext: sec.Ciphertext}); err != nil {
			t.Fatalf("Put %s under new master key: %v", sec.ID, err)
		}
	}
	if _, err := vault.Unlock(fixedMasterKey(origRaw), vault.WrappedKey{ID: dk.ID, Nonce: dk.Nonce, Wrapped: dk.Wrapped, Fingerprint: dk.KEKFingerprint}, vault.Options{AllowDebug: true}); err == nil {
		t.Error("old master key unlocked the rekeyed data key")
	}

	// Rekeying a second time online works seamlessly.
	res2, err := svc.RekeyMasterKey(as("operator"))
	if err != nil {
		t.Fatalf("second RekeyMasterKey: %v", err)
	}
	if res2.DataKeyID == res.DataKeyID || res2.KEKFingerprint == res.KEKFingerprint {
		t.Errorf("second rekey did not rotate keys: %+v vs %+v", res2, res)
	}

	entries, err := svc.Audit(as("owner"), admin.AuditQuery{Latest: true, Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if len(entries.Entries) != 1 || entries.Entries[0].Action != "vault.rekey" || entries.Entries[0].Actor != "operator" {
		t.Errorf("audit = %+v, want vault.rekey by operator", entries.Entries)
	}
	if strings.Contains(string(entries.Entries[0].After), "sk-rekey-cred") {
		t.Error("audit entry leaked secret")
	}

	// Failure writing staged key file rolls back cleanly without modifying DB or live vault.
	missingDirKey := filepath.Join(t.TempDir(), "no-such-dir", "master.key")
	badSvc := admin.New(admin.Options{
		Store:         st,
		Now:           func() time.Time { return t0 },
		Vault:         v,
		KeySource:     vault.FileSource(keyPath),
		KeySourceType: "file",
		MasterKeyFile: missingDirKey,
		VaultOptions:  vault.Options{AllowDebug: true},
	})
	if _, err := badSvc.RekeyMasterKey(as("operator")); err == nil {
		t.Fatal("RekeyMasterKey with unwritable destination succeeded")
	}
	if v.DataKeyID() != res2.DataKeyID {
		t.Errorf("failed rekey changed live DataKeyID to %q, want %q", v.DataKeyID(), res2.DataKeyID)
	}

	// Failure replacing masterKeyFile (e.g., rename onto non-empty directory) must not commit DB or swap live vault.
	blockingDir := filepath.Join(t.TempDir(), "blocking-master.key")
	if err := os.MkdirAll(blockingDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(blockingDir, "keep"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	renameFailSvc := admin.New(admin.Options{
		Store:         st,
		Now:           func() time.Time { return t0 },
		Vault:         v,
		KeySource:     vault.FileSource(keyPath),
		KeySourceType: "file",
		MasterKeyFile: blockingDir,
		VaultOptions:  vault.Options{AllowDebug: true},
	})
	if _, err := renameFailSvc.RekeyMasterKey(as("operator")); err == nil {
		t.Fatal("RekeyMasterKey onto non-empty directory succeeded")
	}
	if v.DataKeyID() != res2.DataKeyID {
		t.Errorf("failed rename left live DataKeyID = %q, want %q", v.DataKeyID(), res2.DataKeyID)
	}
	var dbDK store.DataKey
	if err := st.Do(context.Background(), func(tx *store.Tx) error {
		var err error
		dbDK, err = tx.CurrentDataKey()
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if dbDK.ID != res2.DataKeyID {
		t.Errorf("failed rename committed DB DataKey = %q, want %q", dbDK.ID, res2.DataKeyID)
	}
}

type fixedMasterKey []byte

func (b fixedMasterKey) MasterKey() ([]byte, error) {
	return append([]byte(nil), b...), nil
}
func (fixedMasterKey) String() string { return "old key" }

func TestRestoreDatabasePreV040BackupMintsSetupTokenAndAllowsSetup(t *testing.T) {
	dir := t.TempDir()
	keyBytes, err := os.ReadFile(filepath.Join("..", "store", "fixturegen", "test-master.key"))
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "master.key")
	if err := os.WriteFile(keyPath, keyBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(t.Context(), store.Options{Dir: filepath.Join(dir, "data"), Now: t0})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	src := vault.FileSource(keyPath)
	v, wk, err := vault.Create(src, "dek_live01", vault.Options{AllowDebug: true})
	if err != nil {
		t.Fatal(err)
	}
	defer v.Close()
	if err := st.Do(t.Context(), func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{
			ID: wk.ID, Wrapped: wk.Wrapped, Nonce: wk.Nonce, KEKFingerprint: wk.Fingerprint, CreatedAt: t0,
		})
	}); err != nil {
		t.Fatal(err)
	}

	svc := admin.New(admin.Options{
		Store:           st,
		Now:             func() time.Time { return t0 },
		Vault:           v,
		KeySource:       src,
		KeySourceType:   "file",
		MasterKeyFile:   keyPath,
		VaultOptions:    vault.Options{AllowDebug: true},
		Presets:         profiles.Presets(),
		NormalizePolicy: policy.Normalize,
		Argon2:          admin.Argon2Params{Time: 1, Memory: 64, Threads: 1},
	})
	setupTok, err := svc.CreateSetupToken(t.Context(), admin.SetupPurposeSetup)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CompleteSetup(t.Context(), setupTok.Token, "correct-horse-battery-staple", "curl/8", "127.0.0.1"); err != nil {
		t.Fatal(err)
	}

	v31Bytes, err := os.ReadFile(filepath.Join("..", "store", "fixtures", "v0.3.1.db"))
	if err != nil {
		t.Fatal(err)
	}
	v31Path := filepath.Join(t.TempDir(), "v0.3.1.db")
	if err := os.WriteFile(v31Path, v31Bytes, 0o600); err != nil {
		t.Fatal(err)
	}

	res, err := svc.RestoreDatabase(as("operator"), v31Path)
	if err != nil {
		t.Fatalf("RestoreDatabase(v0.3.1.db): %v", err)
	}
	if !res.OK || !res.NeedsSetup || res.SetupToken == "" {
		t.Fatalf("RestoreResult = %+v, want OK=true NeedsSetup=true non-empty SetupToken", res)
	}
	if _, err := svc.CheckSetupToken(t.Context(), res.SetupToken); err != nil {
		t.Fatalf("CheckSetupToken after restore: %v", err)
	}
	created, err := svc.CompleteSetup(t.Context(), res.SetupToken, "restored-password-12345", "curl/8", "127.0.0.1")
	if err != nil {
		t.Fatalf("CompleteSetup after restore: %v", err)
	}
	if _, err := svc.CheckBrowserSession(t.Context(), []string{created.Token}, "127.0.0.1"); err != nil {
		t.Fatalf("CheckBrowserSession after restore setup: %v", err)
	}
	ups, err := svc.ListUpstreams(as("operator"))
	if err != nil || len(ups.Upstreams) == 0 {
		t.Fatalf("ListUpstreams after restore = %+v, %v; want v0.3.1 fixture upstreams", ups, err)
	}
}
