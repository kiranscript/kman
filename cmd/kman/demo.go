package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kiranscript/kman/internal/cli"
	"github.com/kiranscript/kman/internal/dashboard"
	"github.com/kiranscript/kman/internal/vault"
)

// demoHistory is how far back the demo's traffic starts. It is a week of
// learning, which every key needs before a new place is news, and a day more.
const demoHistory = 9 * 24 * time.Hour

// cmdDemo runs kman on a throwaway install, with a mock upstream and a week of
// traffic that has already set off what kman exists for, and opens its dashboard
// (SPEC §3). It is a second kman, never the reader's: it reads and writes
// nothing of a real install, so it runs on a machine that has one, and it ends
// with nothing left behind.
func cmdDemo(ctx context.Context, args []string, s *sys) int {
	fs := flag.NewFlagSet("demo", flag.ContinueOnError)
	fs.SetOutput(s.stderr)
	configDir := fs.String("config-dir", "", "refused: the demo makes an install of its own")
	printLink := fs.Bool("print-link", false, "print the dashboard link and SSH tunnel commands instead of opening a browser")
	noOpen := fs.Bool("no-open", false, "print the dashboard URL instead of opening a browser")
	if err := fs.Parse(args); err != nil {
		return 1
	}
	if fs.NArg() != 0 {
		fmt.Fprintln(s.stderr, "usage: kman demo [--no-open] [--print-link]")
		return 1
	}
	if *configDir != "" {
		why := "kman demo makes a throwaway install of its own and takes no config directory"
		if _, err := os.Stat(filepath.Join(*configDir, configFile)); err == nil {
			why = *configDir + " holds a kman install, and kman demo never runs against one"
		}
		fmt.Fprintf(s.stderr, "kman demo: %s: it is a throwaway install, with a mock upstream and fake data, in a temporary directory that it deletes when it stops. Run it with no --config-dir.\n", why)
		return 1
	}
	if err := runDemo(ctx, s, *printLink || *noOpen); err != nil {
		fmt.Fprintln(s.stderr, "kman demo:", err)
		return 1
	}
	return 0
}

// demoEnv is the environment the demo reads: the reader's, less every KMAN_
// setting, which could point it at an install of theirs (the admin URL and token,
// the master key, the listeners).
func demoEnv(getenv func(string) string) func(string) string {
	return func(name string) string {
		if strings.HasPrefix(strings.ToUpper(name), "KMAN_") {
			return ""
		}
		return getenv(name)
	}
}

// demoClock is the demo's time: the real one, started back by its history and
// moved forward to the present as the history is made. Time only goes forward.
type demoClock struct {
	offset atomic.Int64 // nanoseconds added to the real time, at most zero
}

func (c *demoClock) now() time.Time { return time.Now().Add(time.Duration(c.offset.Load())) }

// at moves the clock to t, if that is later than it is; the present is the limit.
func (c *demoClock) at(t time.Time) {
	off := min(0, int64(time.Until(t)))
	for {
		cur := c.offset.Load()
		if off <= cur || c.offset.CompareAndSwap(cur, off) {
			return
		}
	}
}

func runDemo(ctx context.Context, s *sys, printLink bool) (err error) {
	ctx, stopHangup := signal.NotifyContext(ctx, syscall.SIGHUP) // a closed terminal ends the demo too
	defer stopHangup()
	dir, err := os.MkdirTemp("", "kman-demo-")
	if err != nil {
		return err
	}
	defer func() {
		// The store is closed by now. A directory that cannot be removed is said, not
		// hidden: it holds a master key that protects nothing, but is still the user's.
		if rerr := os.RemoveAll(dir); rerr != nil {
			err = errors.Join(err, fmt.Errorf("could not delete %s: %w", dir, rerr))
		}
	}()

	clock := &demoClock{}
	clock.offset.Store(-int64(demoHistory))
	ds := *s
	ds.getenv = demoEnv(s.getenv)
	ds.now = clock.now
	ds.inContainer = func() bool { return false } // the key lives and dies with the directory
	ds.passphrase = func(string) ([]byte, error) { return nil, errors.New("the demo uses no passphrase") }
	ds.stopSignals = nil // a second interrupt must not end the process before the directory is gone
	ds.stdout = io.Discard

	in := &initRun{sys: &ds, configDir: dir, dataDir: filepath.Join(dir, "data"), save: false,
		proxyListen: "127.0.0.1:0", adminListen: "127.0.0.1:0", opts: vault.Options{AllowDebug: true}}
	if err := in.run(); err != nil {
		return err
	}
	cfgPath := filepath.Join(dir, configFile)
	cfg, err := loadConfig(cfgPath, ds.getenv)
	if err != nil {
		return err
	}
	// The demo's clients are on this machine, and say where they come from in
	// X-Forwarded-For, as clients behind a proxy do.
	cfg.TrustedProxies = []string{"127.0.0.1/32", "::1/128"}
	raw, err := cfg.marshal()
	if err != nil {
		return err
	}
	if err := os.WriteFile(cfgPath, raw, fileMode); err != nil {
		return err
	}

	mock, err := startDemoUpstream()
	if err != nil {
		return err
	}
	defer mock.Close()

	fmt.Fprintf(s.stdout, "DEMO: a throwaway install in %s, with a mock upstream and fake data.\n"+
		"Nothing leaves this machine, and everything here is deleted when you stop it.\n\nPreparing a week of traffic...\n", dir)
	var seeded sync.WaitGroup
	var story error
	runCtx, stop := context.WithCancel(ctx)
	defer stop()
	log := slog.New(slog.NewTextHandler(s.stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	extras := serveExtras{
		geo:        demoGeo{},
		flushEvery: 100 * time.Millisecond,
		demo:       &dashboard.Demo{ConfigDir: dir},
		reactSPA:   true,
		ready: func(ctx context.Context, run running) {
			seeded.Add(1)
			defer seeded.Done()
			// Commands for the demo's install, by --config-dir, reach it however the reader's
			// shell is set (cli.SaveDemoCredentials).
			if story = cli.SaveDemoCredentials(filepath.Join(dir, cli.CredentialsFile), run.adminURL, in.owner.Secret); story != nil {
				stop()
				return
			}
			if story = tellTheStory(ctx, demoRun{dir: dir, token: in.owner.Secret, clock: clock, mock: mock, run: run}); story != nil {
				stop()
				return
			}
			fmt.Fprintln(s.stdout, "\nThe demo is ready. Press Ctrl+C to stop it and delete it.")
			var listenPort string
			if u, uerr := url.Parse(run.dashboardURL); uerr == nil {
				listenPort = u.Port()
			}
			openDashboardTarget(s, dir, run.dashboardURL+"/ui/", listenPort, printLink)
		},
	}
	err = serveWith(runCtx, &ds, log, dir, vault.Options{AllowDebug: true}, extras)
	seeded.Wait()
	return errors.Join(err, story)
}
