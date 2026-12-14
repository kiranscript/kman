package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/kiranscript/kman/internal/vault"
)

const serviceUsage = "usage: kman service <install|uninstall|start|stop|status>"

func cmdService(ctx context.Context, args []string, s *sys) int {
	if len(args) == 0 {
		fmt.Fprintln(s.stderr, serviceUsage)
		return 1
	}
	action := args[0]
	switch action {
	case "-h", "-help", "--help":
		fmt.Fprintln(s.stderr, serviceUsage)
		return 0
	case "install", "uninstall", "start", "stop", "status":
	default:
		fmt.Fprintln(s.stderr, serviceUsage)
		return 1
	}

	fs := flag.NewFlagSet("service "+action, flag.ContinueOnError)
	fs.SetOutput(s.stderr)
	fs.Usage = func() {
		extra := ""
		if action == "install" {
			extra = " [--allow-debug]"
		}
		fmt.Fprintf(s.stderr, "usage: kman service %s [--config-dir dir] [--name kman] [--system]%s\n", action, extra)
		fs.PrintDefaults()
	}
	configDir := fs.String("config-dir", "", "the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\\kman on Windows)")
	name := fs.String("name", "kman", "service or task name")
	system := fs.Bool("system", false, "manage a system-wide service (systemd system unit, LaunchDaemon, or Windows Service) instead of a user service")
	var allowDebug *bool
	if action == "install" {
		allowDebug = fs.Bool("allow-debug", false, "pass --allow-debug to kman serve")
	}
	if err := fs.Parse(args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 1
	}
	if fs.NArg() != 0 {
		fs.Usage()
		return 1
	}

	dir := *configDir
	if dir == "" {
		if *system && s.goos == "linux" {
			dir = "/etc/kman"
		} else {
			defCfg, _, err := defaultDirs(s.goos, s.getenv)
			if err != nil {
				fmt.Fprintln(s.stderr, "kman service "+action+":", err)
				return 1
			}
			dir = defCfg
		}
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		fmt.Fprintln(s.stderr, "kman service "+action+":", err)
		return 1
	}

	dbg := allowDebug != nil && *allowDebug
	opts := serviceOptions{
		action:     action,
		configDir:  absDir,
		name:       *name,
		system:     *system,
		allowDebug: dbg,
		homeDir:    s.getenv("HOME"),
		xdgConfig:  s.getenv("XDG_CONFIG_HOME"),
	}
	if err := validateServiceName(opts.name); err != nil {
		fmt.Fprintln(s.stderr, "kman service "+action+":", err)
		return 1
	}

	if action == "install" {
		cfgPath := filepath.Join(absDir, configFile)
		if _, statErr := os.Stat(cfgPath); errors.Is(statErr, os.ErrNotExist) {
			if err := autoInit(s, absDir, false, vault.Options{AllowDebug: dbg}); err != nil {
				fmt.Fprintln(s.stderr, "kman service install:", err)
				return 1
			}
		}
	}

	if err := runPlatformService(ctx, opts, s); err != nil {
		fmt.Fprintln(s.stderr, "kman service "+action+":", err)
		return 1
	}
	return 0
}

func execServiceCmd(ctx context.Context, s *sys, cmd serviceCmd) ([]byte, error) {
	if s.serviceExec != nil {
		return s.serviceExec(ctx, cmd.name, cmd.args...)
	}
	return exec.CommandContext(ctx, cmd.name, cmd.args...).CombinedOutput()
}

func runServiceCommands(ctx context.Context, s *sys, cmds []serviceCmd, printOutput bool) error {
	for _, c := range cmds {
		out, err := execServiceCmd(ctx, s, c)
		if printOutput && len(out) > 0 {
			_, _ = s.stdout.Write(out)
		}
		if err != nil && !c.ignoreError {
			msg := stringsTrim(string(out))
			if msg != "" {
				return fmt.Errorf("%s %v: %w\n%s", c.name, c.args, err, msg)
			}
			return fmt.Errorf("%s %v: %w", c.name, c.args, err)
		}
	}
	return nil
}

func stringsTrim(s string) string {
	for len(s) > 0 && (s[len(s)-1] == '\n' || s[len(s)-1] == '\r' || s[len(s)-1] == ' ') {
		s = s[:len(s)-1]
	}
	return s
}

func writeServiceFile(path, content string, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	return os.WriteFile(path, []byte(content), mode)
}
