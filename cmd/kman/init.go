package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

const (
	dirMode  os.FileMode = 0o700
	fileMode os.FileMode = 0o600
)

// errRefused is an auto-init run that refused and has already printed why.
var errRefused = errors.New("refused")

// initRun initializes config, master key, and data directory for auto-init and demo.
type initRun struct {
	*sys
	configDir, dataDir, source string
	proxyListen, adminListen   string // empty: from the environment, else the default
	allowPlain                 *bool  // nil: from the environment, else false
	auto                       bool   // auto-init by kman / kman serve
	requireExternalKey         bool   // refuse auto-init unless an external master key is supplied
	opts                       vault.Options

	created []string // in order of creation
}

func hasExternalMasterKey(getenv func(string) string) bool {
	return getenv(keyFileEnv) != "" || getenv(vault.EnvVar) != "" || getenv("CREDENTIALS_DIRECTORY") != ""
}

func autoInit(s *sys, configDir string, requireExternal bool, opts vault.Options) error {
	in := &initRun{
		sys:                s,
		configDir:          configDir,
		auto:               true,
		requireExternalKey: requireExternal,
		opts:               opts,
	}
	if err := in.run(); err != nil {
		in.rollback()
		if errors.Is(err, errRefused) {
			return errors.New("this looks like a container, and no external master key was given")
		}
		return err
	}
	return nil
}

func (in *initRun) run() error {
	if in.requireExternalKey && !hasExternalMasterKey(in.getenv) {
		return fmt.Errorf("no external master key supplied (%s, %s, or CREDENTIALS_DIRECTORY)", vault.EnvVar, keyFileEnv)
	}
	if err := in.resolveDirs(); err != nil {
		return err
	}
	cfgPath := filepath.Join(in.configDir, configFile)
	if _, err := os.Stat(cfgPath); err == nil {
		return fmt.Errorf("%s already exists: this install is set up, so run kman serve", cfgPath)
	}
	if _, err := os.Stat(filepath.Join(in.dataDir, store.FileName)); err == nil {
		return fmt.Errorf("%s already holds a kman database: init never overwrites one", in.dataDir)
	}
	container := in.inContainer()
	cfg := Config{DataDir: in.dataDir}
	if err := in.chooseListeners(&cfg); err != nil {
		return err
	}
	if err := in.chooseKeySource(&cfg, container); err != nil {
		return err
	}
	// Refuse now what serve would refuse later, before writing anything.
	if err := cfg.check(); err != nil {
		return err
	}
	if cfg.MasterKeyFile != "" {
		if within, err := inside(in.dataDir, cfg.MasterKeyFile); err != nil {
			return err
		} else if within {
			return fmt.Errorf("%s: %w; pick a data directory apart from %s", cfg.MasterKeyFile, errKeyInDataDir, in.configDir)
		}
	}

	if err := in.mkdir(in.configDir); err != nil {
		return err
	}
	src, err := in.keyMaterial(cfg)
	if err != nil {
		return err
	}
	dekID, err := store.NewID(nil, "dek_")
	if err != nil {
		return err
	}
	v, wk, err := vault.Create(src, dekID, in.opts)
	if err != nil {
		return err
	}
	v.Close() // serve unlocks the data key again
	if err := in.createStore(wk); err != nil {
		return err
	}
	yaml, err := cfg.marshal()
	if err != nil {
		return err
	}
	if err := in.writeFile(cfgPath, yaml); err != nil {
		return err
	}
	in.created = nil // set up: nothing to roll back from here on
	return nil
}

// resolveDirs fills in the default directories and makes both absolute.
func (in *initRun) resolveDirs() error {
	if in.auto && in.dataDir == "" {
		if v := in.getenv("KMAN_DATA_DIR"); v != "" {
			in.dataDir = v
		} else if in.getenv("CREDENTIALS_DIRECTORY") != "" && in.getenv("STATE_DIRECTORY") != "" {
			in.dataDir = in.getenv("STATE_DIRECTORY")
		}
	}
	if in.configDir == "" || in.dataDir == "" {
		config, data, err := defaultDirs(in.goos, in.getenv)
		if err != nil {
			if in.auto && in.configDir != "" {
				absCfg, absErr := filepath.Abs(in.configDir)
				if absErr != nil {
					return absErr
				}
				if in.dataDir == "" {
					in.dataDir = filepath.Join(filepath.Dir(absCfg), "kman-data")
				}
			} else {
				return err
			}
		} else {
			if in.configDir == "" {
				in.configDir = config
			}
			if in.dataDir == "" {
				in.dataDir = data
			}
		}
	}
	var err error
	if in.configDir, err = filepath.Abs(in.configDir); err != nil {
		return err
	}
	in.dataDir, err = filepath.Abs(in.dataDir)
	return err
}

// chooseListeners settles the listeners: a flag, else its environment
// variable, else loopback (invariant 8). The variables are for
// docker compose run --rm kman init, which passes no flags.
func (in *initRun) chooseListeners(cfg *Config) error {
	pick := func(flag, env, def string) string {
		if flag != "" {
			return flag
		}
		if v := in.getenv(env); v != "" {
			return v
		}
		return def
	}
	cfg.ProxyListen = pick(in.proxyListen, proxyListenEnv, defaultProxyListen)
	cfg.AdminListen = pick(in.adminListen, adminListenEnv, defaultAdminListen)
	switch v := in.getenv(allowPlainHTTPEnv); {
	case in.allowPlain != nil:
		cfg.AllowPlainHTTP = *in.allowPlain
	case v != "":
		b, err := strconv.ParseBool(v)
		if err != nil {
			return fmt.Errorf("$%s=%q is not true or false", allowPlainHTTPEnv, v)
		}
		cfg.AllowPlainHTTP = b
	}
	return nil
}

// chooseKeySource settles the key source and the master key file. With no
// --key-source, a key from outside (KMAN_MASTER_KEY_FILE, and in a
// container KMAN_MASTER_KEY or a systemd credential) wins over making a
// new key file. In a container, init refuses to make a key, since the key
// would land on the container's filesystem or volume.
func (in *initRun) chooseKeySource(cfg *Config, container bool) error {
	keyFile := in.getenv(keyFileEnv)
	src := in.source
	if src == "" {
		switch {
		case keyFile != "":
			src = keySourceFile
		case (container || in.auto) && in.getenv(vault.EnvVar) != "":
			src = keySourceEnv
		case (container || in.auto) && in.getenv("CREDENTIALS_DIRECTORY") != "":
			src = keySourceSystemd
		default:
			src = keySourceFile
		}
	}
	cfg.KeySource = src
	fromOutside := false
	switch src {
	case keySourceFile:
		if keyFile != "" {
			abs, err := filepath.Abs(keyFile)
			if err != nil {
				return err
			}
			cfg.MasterKeyFile, fromOutside = abs, true
		} else {
			cfg.MasterKeyFile = filepath.Join(in.configDir, masterKeyFile)
		}
	case keySourcePassphrase:
		cfg.MasterKeyFile = filepath.Join(in.configDir, sealedKeyFile)
	case keySourceEnv:
		fromOutside = in.getenv(vault.EnvVar) != ""
	case keySourceSystemd:
		fromOutside = in.getenv("CREDENTIALS_DIRECTORY") != ""
	default:
		return fmt.Errorf("--key-source %q is not one of file, systemd-creds, passphrase, env", src)
	}
	if container && !fromOutside {
		fmt.Fprintf(in.stderr, "kman: this looks like a container, and no master key was given (key source %s).\n\n%s", src, dockerSteps)
		return errRefused
	}
	return nil
}

// keyMaterial makes the master key when init owns it, and returns the
// source to read it back from.
func (in *initRun) keyMaterial(cfg Config) (vault.KeySource, error) {
	switch cfg.KeySource {
	case keySourceFile:
		if in.getenv(keyFileEnv) == "" {
			mk := vault.NewMasterKey()
			defer clear(mk)
			text := vault.EncodeMasterKey(mk)
			defer clear(text)
			if err := in.writeFile(cfg.MasterKeyFile, text); err != nil {
				return nil, err
			}
		}
		return vault.FileSource(cfg.MasterKeyFile), nil
	case keySourcePassphrase:
		pass, err := in.newPassphrase()
		if err != nil {
			return nil, err
		}
		defer clear(pass)
		mk := vault.NewMasterKey()
		defer clear(mk)
		sealed, err := vault.SealMasterKey(mk, pass)
		if err != nil {
			return nil, err
		}
		if err := in.writeFile(cfg.MasterKeyFile, sealed); err != nil {
			return nil, err
		}
		// Create unseals the file again with this copy, so init asks only
		// twice; the passphrase source wipes it after use.
		again := bytes.Clone(pass)
		return vault.PassphraseSource(cfg.MasterKeyFile, func() ([]byte, error) { return again, nil }), nil
	}
	return keySource(cfg, in.stderr, nil)
}

// newPassphrase asks for a passphrase twice.
func (s *sys) newPassphrase() ([]byte, error) {
	pass, err := s.passphrase("Passphrase for the master key: ")
	if err != nil {
		return nil, fmt.Errorf("read the passphrase: %w", err)
	}
	if len(pass) == 0 {
		return nil, errors.New("the passphrase is empty")
	}
	again, err := s.passphrase("The same passphrase again: ")
	defer clear(again)
	if err != nil {
		clear(pass)
		return nil, fmt.Errorf("read the passphrase: %w", err)
	}
	if !bytes.Equal(pass, again) {
		clear(pass)
		return nil, errors.New("the two passphrases differ")
	}
	return pass, nil
}

// createStore creates the database with the wrapped data key.
func (in *initRun) createStore(wk vault.WrappedKey) error {
	if _, err := os.Stat(in.dataDir); errors.Is(err, os.ErrNotExist) {
		in.created = append(in.created, in.dataDir)
	}
	db := filepath.Join(in.dataDir, store.FileName)
	in.created = append(in.created, db, db+"-wal", db+"-shm")
	now := in.now()
	ctx := context.Background()
	st, err := store.Open(ctx, store.Options{Dir: in.dataDir, Now: now})
	if err != nil {
		return err
	}
	err = st.Do(ctx, func(tx *store.Tx) error {
		return tx.CreateDataKey(store.DataKey{ID: wk.ID, Wrapped: wk.Wrapped, Nonce: wk.Nonce,
			KEKFingerprint: wk.Fingerprint, CreatedAt: now})
	})
	if cerr := st.Close(); err == nil {
		err = cerr
	}
	return err
}

// mkdir creates dir 0700 if it is missing.
func (in *initRun) mkdir(dir string) error {
	if _, err := os.Stat(dir); err == nil {
		return nil
	}
	if parent := filepath.Dir(dir); parent != dir {
		if _, err := os.Stat(parent); errors.Is(err, os.ErrNotExist) {
			if err := in.mkdir(parent); err != nil {
				return err
			}
		}
	}
	if err := os.Mkdir(dir, dirMode); err != nil {
		return err
	}
	in.created = append(in.created, dir)
	return nil
}

func (in *initRun) writeFile(path string, data []byte) error {
	if err := writeNew(path, data); err != nil {
		return err
	}
	in.created = append(in.created, path)
	return nil
}

// writeNew writes data to a new 0600 file, and fails if path exists.
func writeNew(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, fileMode)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync() // it may hold the only copy of a master key
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}

// rollback removes what this run created, newest first.
func (in *initRun) rollback() {
	for i := len(in.created) - 1; i >= 0; i-- {
		os.Remove(in.created[i])
	}
}
