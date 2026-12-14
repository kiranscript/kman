package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kiranscript/kman/internal/vault"
)

func vaultOptionsAllowDebug() vault.Options {
	return vault.Options{AllowDebug: true}
}

// initListeners runs initRun with a fresh key file and returns the kman.yaml it
// wrote, or the error when it refused.
func initListeners(t *testing.T, env map[string]string, mut func(*initRun)) (Config, error) {
	t.Helper()
	dir := t.TempDir()
	config := filepath.Join(dir, "config")
	s, _, _ := testSys(t, env)
	in := &initRun{
		sys:       s,
		configDir: config,
		dataDir:   filepath.Join(dir, "data"),
		opts:      vault.Options{AllowDebug: true},
	}
	if mut != nil {
		mut(in)
	}
	if err := in.run(); err != nil {
		in.rollback()
		if _, serr := os.Stat(config); serr == nil {
			t.Errorf("initRun failed (%v) but left %s behind", err, config)
		}
		return Config{}, err
	}
	c, err := loadConfig(filepath.Join(config, configFile), s.getenv)
	if err != nil {
		t.Fatalf("serve could not load what initRun wrote: %v", err)
	}
	return c, nil
}

func TestInitListensOnLoopbackByDefault(t *testing.T) {
	c, err := initListeners(t, nil, nil)
	if err != nil {
		t.Fatalf("initListeners failed: %v", err)
	}
	if c.ProxyListen != "127.0.0.1:8080" || c.AdminListen != "127.0.0.1:8081" || c.AllowPlainHTTP {
		t.Errorf("listeners = %s, %s, allow_plain_http %v; want 127.0.0.1:8080, 127.0.0.1:8081, false",
			c.ProxyListen, c.AdminListen, c.AllowPlainHTTP)
	}
}

func TestInitWritesTheListenersItIsGiven(t *testing.T) {
	allow := true
	c, err := initListeners(t, nil, func(in *initRun) {
		in.proxyListen = "0.0.0.0:8080"
		in.adminListen = "0.0.0.0:8081"
		in.allowPlain = &allow
	})
	if err != nil {
		t.Fatalf("initListeners failed: %v", err)
	}
	if c.ProxyListen != "0.0.0.0:8080" || c.AdminListen != "0.0.0.0:8081" || !c.AllowPlainHTTP {
		t.Errorf("listeners = %s, %s, allow_plain_http %v; want 0.0.0.0:8080, 0.0.0.0:8081, true",
			c.ProxyListen, c.AdminListen, c.AllowPlainHTTP)
	}
}

func TestInitTakesTheListenersFromTheEnvironment(t *testing.T) {
	c, err := initListeners(t, map[string]string{
		"KMAN_PROXY_LISTEN": "0.0.0.0:8080", "KMAN_ADMIN_LISTEN": "0.0.0.0:8081", "KMAN_ALLOW_PLAIN_HTTP": "true",
	}, nil)
	if err != nil {
		t.Fatalf("initListeners failed: %v", err)
	}
	if c.ProxyListen != "0.0.0.0:8080" || c.AdminListen != "0.0.0.0:8081" || !c.AllowPlainHTTP {
		t.Errorf("listeners = %s, %s, allow_plain_http %v; want 0.0.0.0:8080, 0.0.0.0:8081, true",
			c.ProxyListen, c.AdminListen, c.AllowPlainHTTP)
	}
}

func TestInitFieldsWinOverTheEnvironment(t *testing.T) {
	c, err := initListeners(t, map[string]string{"KMAN_PROXY_LISTEN": "0.0.0.0:8080"}, func(in *initRun) {
		in.proxyListen = "127.0.0.1:9090"
	})
	if err != nil {
		t.Fatalf("initListeners failed: %v", err)
	}
	if c.ProxyListen != "127.0.0.1:9090" {
		t.Errorf("proxy_listen = %s, want 127.0.0.1:9090", c.ProxyListen)
	}
}

// Invariant 8: plain HTTP on a non-loopback admin address is refused unless
// explicitly enabled. initRun refuses what serve would, before writing anything.
func TestInitRefusesAPlainHTTPAdminOffLoopback(t *testing.T) {
	_, err := initListeners(t, nil, func(in *initRun) {
		in.adminListen = "0.0.0.0:8081"
	})
	if err == nil {
		t.Fatal("initListeners accepted plain HTTP admin off loopback")
	}
	if !strings.Contains(err.Error(), "allow_plain_http") {
		t.Errorf("err does not say how to enable it: %v", err)
	}
}

func TestInitRefusesABadListenerSetting(t *testing.T) {
	for name, tc := range map[string]struct {
		env map[string]string
		mut func(*initRun)
	}{
		"proxy not host:port":   {mut: func(in *initRun) { in.proxyListen = "8080" }},
		"plain HTTP not a bool": {env: map[string]string{"KMAN_ALLOW_PLAIN_HTTP": "maybe"}},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := initListeners(t, tc.env, tc.mut); err == nil {
				t.Error("initListeners accepted bad setting")
			}
		})
	}
}
