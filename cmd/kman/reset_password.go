package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"github.com/kiranscript/kman/internal/admin"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

const resetPasswordUsage = "reset-password [--config-dir dir] [--allow-debug]"

// cmdResetPassword is a host-only recovery command that verifies the local
// master key against the database and mints a fresh one-time browser setup URL.
func cmdResetPassword(ctx context.Context, args []string, s *sys) int {
	fs := flag.NewFlagSet("reset-password", flag.ContinueOnError)
	fs.SetOutput(s.stderr)
	configDir := fs.String("config-dir", "", "the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\\kman on Windows)")
	allowDebug := fs.Bool("allow-debug", false, "skip the process hardening that keeps the master key out of core dumps and debuggers")
	if ok, code := parseFlags(fs, args, resetPasswordUsage, offlineSummaries["reset-password"], s); !ok {
		return code
	}
	if fs.NArg() != 0 {
		fmt.Fprintln(s.stderr, "usage: kman "+resetPasswordUsage)
		return 1
	}
	if err := runResetPassword(ctx, s, *configDir, vault.Options{AllowDebug: *allowDebug}); err != nil {
		fmt.Fprintln(s.stderr, "kman reset-password:", err)
		return 1
	}
	return 0
}

func runResetPassword(ctx context.Context, s *sys, configDir string, opts vault.Options) error {
	if configDir == "" {
		dir, _, err := defaultDirs(s.goos, s.getenv)
		if err != nil {
			return err
		}
		configDir = dir
	}
	cfg, err := loadConfig(filepath.Join(configDir, configFile), s.getenv)
	if err != nil {
		return err
	}
	dash, err := cfg.planDashboard()
	if err != nil {
		return fmt.Errorf("dashboard is disabled: %w", err)
	}
	origin, err := resolveDashboardOrigin(dash, s.getenv("KMAN_ADMIN_URL"))
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(cfg.DataDir, store.FileName)); err != nil {
		return fmt.Errorf("%s holds no kman database (%v): there is nothing to reset", cfg.DataDir, err)
	}
	src, err := keySource(cfg, s.stderr, func() ([]byte, error) {
		return s.passphrase("kman: passphrase for " + cfg.MasterKeyFile + ": ")
	})
	if err != nil {
		return err
	}
	st, err := store.Open(ctx, store.Options{Dir: cfg.DataDir, Now: s.now()})
	if err != nil {
		return err
	}
	defer st.Close()

	var dk store.DataKey
	if err := st.Do(ctx, func(tx *store.Tx) error {
		var derr error
		dk, derr = tx.CurrentDataKey()
		return derr
	}); err != nil {
		return err
	}
	v, err := vault.Unlock(src, vault.WrappedKey{ID: dk.ID, Nonce: dk.Nonce, Wrapped: dk.Wrapped, Fingerprint: dk.KEKFingerprint}, opts)
	if err != nil {
		return err
	}
	v.Close()

	svc := admin.New(admin.Options{Store: st, Now: s.now})
	tok, err := svc.CreateSetupToken(ctx, admin.SetupPurposeReset)
	if err != nil {
		return err
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return ctx.Err()
	}
	resetURL := origin.String() + "/ui/setup/" + tok.Token
	fmt.Fprintf(s.stdout, "Open this one-time password reset link in your browser (valid for 1 hour):\n\n  %s\n", resetURL)
	return nil
}
