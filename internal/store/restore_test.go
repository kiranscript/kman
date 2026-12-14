package store_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	"github.com/kiranscript/kman/internal/store"
)

// installWith makes a data directory whose one upstream is named name.
func installWith(t *testing.T, name string) string {
	t.Helper()
	dir := t.TempDir()
	s, err := store.Open(t.Context(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	do(t, s, func(tx *store.Tx) error {
		if err := tx.CreateDataKey(store.DataKey{ID: "dek_" + name, Wrapped: []byte("w"), Nonce: []byte("n"), KEKFingerprint: "mkf_1", CreatedAt: now}); err != nil {
			return err
		}
		_, err := tx.CreateUpstream(openai(name))
		return err
	})
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	return dir
}

// backupOf backs the install in dir up to a file and returns its path.
func backupOf(t *testing.T, dir string) string {
	t.Helper()
	s, err := store.Open(t.Context(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	dst := filepath.Join(t.TempDir(), "kman.backup")
	if err := s.Backup(t.Context(), dst); err != nil {
		t.Fatal(err)
	}
	return dst
}

// upstreamNames are the upstreams in the database in dir.
func upstreamNames(t *testing.T, dir string) []string {
	t.Helper()
	s, err := store.Open(t.Context(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var names []string
	do(t, s, func(tx *store.Tx) error {
		us, err := tx.Upstreams()
		for _, u := range us {
			names = append(names, u.Name)
		}
		return err
	})
	return names
}

func TestInspectBackupReadsWhatRestoreNeedsToKnow(t *testing.T) {
	src := installWith(t, "from-backup")
	info, err := store.InspectBackup(t.Context(), backupOf(t, src))
	if err != nil {
		t.Fatalf("InspectBackup: %v", err)
	}
	if info.SchemaVersion != store.SchemaVersion || info.InstallID == "" || info.DataKey.ID != "dek_from-backup" || info.DataKey.KEKFingerprint != "mkf_1" {
		t.Errorf("InspectBackup = %+v", info)
	}
}

func TestInspectBackupRefusesWhatIsNotAKmanDatabase(t *testing.T) {
	junk := filepath.Join(t.TempDir(), "junk")
	if err := os.WriteFile(junk, []byte("this is not a database, just text, long enough to have a header, "+string(make([]byte, 200))), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.InspectBackup(t.Context(), junk); err == nil {
		t.Error("InspectBackup accepted a text file")
	}
	if _, err := store.InspectBackup(t.Context(), filepath.Join(t.TempDir(), "missing")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("InspectBackup of a missing file: %v, want ErrNotExist", err)
	}
	if _, err := store.InspectBackup(t.Context(), emptyDatabase(t)); err == nil {
		t.Error("InspectBackup accepted a database that is not kman's")
	}
}

func TestRestoreReplacesTheDatabaseAndKeepsTheOldOneAside(t *testing.T) {
	backup := backupOf(t, installWith(t, "from-backup"))
	dir := installWith(t, "current")
	if err := store.Restore(t.Context(), dir, backup); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	if got := upstreamNames(t, dir); len(got) != 1 || got[0] != "from-backup" {
		t.Errorf("after the restore the upstreams are %v, want [from-backup]", got)
	}
	// What was there is not lost: it is the way back.
	aside := t.TempDir()
	copyFile(t, filepath.Join(dir, store.FileName+".before-restore"), filepath.Join(aside, store.FileName))
	if got := upstreamNames(t, aside); len(got) != 1 || got[0] != "current" {
		t.Errorf("the copy set aside holds %v, want [current]", got)
	}
	if runtime.GOOS != "windows" {
		if fi, err := os.Stat(filepath.Join(dir, store.FileName)); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("restored database mode = %v, %v, want 0600", fi.Mode(), err)
		}
	}
	if m, _ := filepath.Glob(filepath.Join(dir, "*.restoring")); len(m) != 0 {
		t.Errorf("staging files left behind: %v", m)
	}
}

func TestRestoreIsRefusedWhileAServerHoldsTheDatabase(t *testing.T) {
	backup := backupOf(t, installWith(t, "from-backup"))
	dir := installWith(t, "current")
	held, err := store.Open(t.Context(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	do(t, held, func(tx *store.Tx) error { _, err := tx.Meta(); return err })

	if err := store.Restore(t.Context(), dir, backup); !errors.Is(err, store.ErrHeld) {
		t.Fatalf("Restore beside a running store: %v, want ErrHeld", err)
	}
	do(t, held, func(tx *store.Tx) error {
		us, err := tx.Upstreams()
		if err == nil && (len(us) != 1 || us[0].Name != "current") {
			t.Errorf("a refused restore changed the database: %v", us)
		}
		return err
	})
	if _, err := os.Stat(filepath.Join(dir, store.FileName+".before-restore")); err == nil {
		t.Error("a refused restore set the database aside")
	}
}

func TestRestoreRefusesABackupThatIsNotOneAndChangesNothing(t *testing.T) {
	dir := installWith(t, "current")
	junk := filepath.Join(t.TempDir(), "junk")
	os.WriteFile(junk, make([]byte, 4096), 0o600)
	if err := store.Restore(t.Context(), dir, junk); err == nil {
		t.Fatal("Restore accepted a file of zeros")
	}
	if got := upstreamNames(t, dir); len(got) != 1 || got[0] != "current" {
		t.Errorf("a refused restore changed the database: %v", got)
	}
}

func TestRestoreWorksWhereThereIsNoDatabaseYet(t *testing.T) {
	backup := backupOf(t, installWith(t, "from-backup"))
	dir := filepath.Join(t.TempDir(), "fresh", "data")
	if err := store.Restore(t.Context(), dir, backup); err != nil {
		t.Fatalf("Restore into an empty place: %v", err)
	}
	if got := upstreamNames(t, dir); len(got) != 1 || got[0] != "from-backup" {
		t.Errorf("upstreams = %v, want [from-backup]", got)
	}
	if runtime.GOOS != "windows" {
		if fi, err := os.Stat(dir); err != nil || fi.Mode().Perm() != 0o700 {
			t.Errorf("data directory mode = %v, %v, want 0700", fi.Mode(), err)
		}
	}
}

func TestRestoreReplacesADamagedDatabase(t *testing.T) {
	backup := backupOf(t, installWith(t, "from-backup"))
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, store.FileName), []byte("damaged, not a database at all"+string(make([]byte, 4096))), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store.Restore(t.Context(), dir, backup); err != nil {
		t.Fatalf("Restore over a damaged database: %v", err)
	}
	if got := upstreamNames(t, dir); len(got) != 1 || got[0] != "from-backup" {
		t.Errorf("upstreams = %v, want [from-backup]", got)
	}
}

func TestRestoreLeavesNothingOfTheOldWriteAheadLog(t *testing.T) {
	backup := backupOf(t, installWith(t, "from-backup"))
	dir := installWith(t, "current")
	// A crash leaves a log behind; the old database is recovered before it is set aside.
	if err := os.WriteFile(filepath.Join(dir, store.FileName+"-wal"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store.Restore(context.Background(), dir, backup); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if fi, err := os.Stat(filepath.Join(dir, store.FileName+suffix)); err == nil && fi.Size() != 0 {
			t.Errorf("%s%s is left beside the restored database, %d bytes", store.FileName, suffix, fi.Size())
		}
	}
}

// emptyDatabase is a valid SQLite file that holds no kman tables.
func emptyDatabase(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "other.db")
	db, err := sql.Open("sqlite", p) // the driver the store registers
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE other (x INTEGER)`); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestStoreReplaceSwapsLiveDatabaseRetainsBackupWakesWatchersAndDrainsWrites(t *testing.T) {
	backup := backupOf(t, installWith(t, "from-backup"))
	dir := installWith(t, "current")

	s, err := store.Open(t.Context(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	watchCtx, cancelWatch := context.WithCancel(t.Context())
	defer cancelWatch()
	changed := s.Watch(watchCtx)

	var wg sync.WaitGroup
	stop := make(chan struct{})
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				err := s.Do(t.Context(), func(tx *store.Tx) error {
					us, err := tx.Upstreams()
					if err != nil {
						return err
					}
					if len(us) != 1 || (us[0].Name != "current" && us[0].Name != "from-backup") {
						t.Errorf("unexpected upstreams during Replace: %+v", us)
					}
					return nil
				})
				if err != nil {
					t.Errorf("concurrent Do failed during Replace: %v", err)
					return
				}
			}
		}()
	}

	if err := s.Replace(t.Context(), backup); err != nil {
		close(stop)
		wg.Wait()
		t.Fatalf("Replace: %v", err)
	}
	close(stop)
	wg.Wait()

	select {
	case <-changed:
	default:
		t.Error("Watch channel was not notified by Replace")
	}

	do(t, s, func(tx *store.Tx) error {
		us, err := tx.Upstreams()
		if err != nil {
			return err
		}
		if len(us) != 1 || us[0].Name != "from-backup" {
			t.Fatalf("upstreams after Replace = %+v, want [from-backup]", us)
		}
		// Subsequent mutation still wakes the watcher registered before Replace.
		_, err = tx.CreateUpstream(openai("after-replace"))
		return err
	})
	select {
	case <-changed:
	default:
		t.Error("Watch channel registered before Replace did not fire on subsequent commit")
	}

	aside := t.TempDir()
	copyFile(t, filepath.Join(dir, store.FileName+".before-restore"), filepath.Join(aside, store.FileName))
	if got := upstreamNames(t, aside); len(got) != 1 || got[0] != "current" {
		t.Errorf("before-restore copy holds %v, want [current]", got)
	}
	if runtime.GOOS != "windows" {
		if fi, err := os.Stat(filepath.Join(dir, store.FileName)); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("restored database mode = %v, %v, want 0600", fi.Mode(), err)
		}
	}
	if m, _ := filepath.Glob(filepath.Join(dir, "*.restoring")); len(m) != 0 {
		t.Errorf("staging files left behind: %v", m)
	}
}

func TestStoreReplaceRefusesBadFilesAndMigratesOlderFixture(t *testing.T) {
	dir := installWith(t, "current")
	s, err := store.Open(t.Context(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	junk := filepath.Join(t.TempDir(), "junk.db")
	if err := os.WriteFile(junk, []byte("not a sqlite file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.Replace(t.Context(), junk); err == nil {
		t.Fatal("Replace accepted junk file")
	}
	if err := s.Replace(t.Context(), filepath.Join(t.TempDir(), "missing.db")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("Replace missing file = %v, want ErrNotExist", err)
	}
	if _, err := os.Stat(filepath.Join(dir, store.FileName+".before-restore")); err == nil {
		t.Error("failed Replace left a before-restore copy")
	}
	do(t, s, func(tx *store.Tx) error {
		us, err := tx.Upstreams()
		if err != nil {
			return err
		}
		if len(us) != 1 || us[0].Name != "current" {
			t.Fatalf("failed Replace modified live upstreams: %+v", us)
		}
		return nil
	})

	// Restore an older v0.3.1 fixture and confirm migration 0004 runs automatically.
	v31, err := os.ReadFile(filepath.Join("fixtures", "v0.3.1.db"))
	if err != nil {
		t.Fatal(err)
	}
	v31Path := filepath.Join(t.TempDir(), "v0.3.1.db")
	if err := os.WriteFile(v31Path, v31, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := s.Replace(t.Context(), v31Path); err != nil {
		t.Fatalf("Replace(v0.3.1.db): %v", err)
	}
	do(t, s, func(tx *store.Tx) error {
		has, err := tx.HasOperatorPassword()
		if err != nil {
			return err
		}
		if has {
			t.Error("migrated v0.3.1 fixture unexpectedly has operator password")
		}
		return nil
	})
}

func TestInspectBackupSecretsReadsCredentialsAndAlertChannels(t *testing.T) {
	dir := installWith(t, "with-secrets")
	s, err := store.Open(t.Context(), store.Options{Dir: dir, Now: now})
	if err != nil {
		t.Fatal(err)
	}
	var credID, chanID string
	do(t, s, func(tx *store.Tx) error {
		us, err := tx.Upstreams()
		if err != nil {
			return err
		}
		c, err := tx.CreateCredential(store.Credential{
			UpstreamID: us[0].ID, Name: "cred1",
			Ciphertext: []byte("ct-cred"), Nonce: []byte("n-cred"), DataKeyID: "dek_with-secrets", CreatedAt: now,
		})
		if err != nil {
			return err
		}
		credID = c.ID
		ch, err := tx.CreateAlertChannel(store.AlertChannel{
			Name: "ops", Kind: "slack", DisplayHost: "hooks.slack.com", MinSeverity: "medium",
			ConfigCiphertext: []byte("ct-chan"), Nonce: []byte("n-chan"), DataKeyID: "dek_with-secrets", CreatedAt: now,
		})
		if err != nil {
			return err
		}
		chanID = ch.ID
		return nil
	})
	dst := filepath.Join(t.TempDir(), "backup.db")
	if err := s.Backup(t.Context(), dst); err != nil {
		t.Fatal(err)
	}
	s.Close()

	secrets, err := store.InspectBackupSecrets(t.Context(), dst)
	if err != nil {
		t.Fatalf("InspectBackupSecrets: %v", err)
	}
	if len(secrets) != 2 {
		t.Fatalf("InspectBackupSecrets returned %d secrets, want 2: %+v", len(secrets), secrets)
	}
	seen := map[string]bool{}
	for _, sec := range secrets {
		seen[sec.ID] = true
	}
	if !seen[credID] || !seen[chanID] {
		t.Errorf("secrets = %+v, want %q and %q", secrets, credID, chanID)
	}
}
