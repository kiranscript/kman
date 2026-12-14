package main

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type recordedCmd struct {
	name string
	args []string
}

func TestServiceHelpAndValidation(t *testing.T) {
	for _, args := range [][]string{
		{"service", "--help"},
		{"service", "install", "-h"},
		{"service", "uninstall", "-h"},
		{"service", "start", "-h"},
		{"service", "stop", "-h"},
		{"service", "status", "-h"},
	} {
		s, _, stderr := testSys(t, nil)
		if code := run(t.Context(), args, s); code != 0 {
			t.Fatalf("kman %v exited %d, want 0:\n%s", args, code, stderr)
		}
		if !strings.Contains(stderr.String(), "usage: kman service") {
			t.Fatalf("kman %v unexpected help:\n%s", args, stderr)
		}
	}

	s, _, _ := testSys(t, nil)
	if code := run(t.Context(), []string{"service", "bogus"}, s); code != 1 {
		t.Fatalf("kman service bogus exited %d, want 1", code)
	}
	if code := run(t.Context(), []string{"service", "install", "--name", "../bad"}, s); code != 1 {
		t.Fatalf("kman service install invalid name exited %d, want 1", code)
	}
}

func TestServicePlanLinuxUserAndSystem(t *testing.T) {
	opts := serviceOptions{
		action:     "install",
		configDir:  "/home/op/.config/kman",
		dataDir:    "/home/op/.local/share/kman",
		name:       "kman",
		exePath:    "/usr/local/bin/kman",
		homeDir:    "/home/op",
		xdgConfig:  "/home/op/.config",
		allowDebug: true,
	}
	p, err := buildServicePlan("linux", opts)
	if err != nil {
		t.Fatal(err)
	}
	if p.manager != "systemd" {
		t.Errorf("manager = %q, want systemd", p.manager)
	}
	if filepath.ToSlash(p.unitPath) != "/home/op/.config/systemd/user/kman.service" {
		t.Errorf("unitPath = %q", p.unitPath)
	}
	for _, want := range []string{
		`ExecStart="/usr/local/bin/kman" serve --config-dir "/home/op/.config/kman" --allow-debug`,
		"WantedBy=default.target",
		"UMask=0077",
		"LimitCORE=0",
	} {
		if !strings.Contains(p.unitContent, want) {
			t.Errorf("systemd user unit lacks %q:\n%s", want, p.unitContent)
		}
	}
	if len(p.commands) != 2 || p.commands[0].name != "systemctl" || p.commands[0].args[0] != "--user" {
		t.Errorf("unexpected user commands: %+v", p.commands)
	}

	opts.system = true
	opts.name = "kman-prod"
	opts.configDir = "/etc/kman"
	sysPlan, err := buildServicePlan("linux", opts)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.ToSlash(sysPlan.unitPath) != "/etc/systemd/system/kman-prod.service" {
		t.Errorf("system unitPath = %q", sysPlan.unitPath)
	}
	if !strings.Contains(sysPlan.unitContent, "WantedBy=multi-user.target") {
		t.Errorf("system unit lacks multi-user.target:\n%s", sysPlan.unitContent)
	}
	if sysPlan.commands[0].args[0] == "--user" {
		t.Errorf("system commands unexpectedly passed --user: %+v", sysPlan.commands)
	}
}

func TestServicePlanDarwinUserAndSystem(t *testing.T) {
	opts := serviceOptions{
		action:    "install",
		configDir: "/Users/op/Library/Application Support/kman",
		dataDir:   "/Users/op/.local/share/kman",
		name:      "kman",
		exePath:   "/opt/homebrew/bin/kman",
		homeDir:   "/Users/op",
		uid:       "501",
	}
	p, err := buildServicePlan("darwin", opts)
	if err != nil {
		t.Fatal(err)
	}
	if p.manager != "launchd" || p.serviceID != "dev.kman.kman" {
		t.Errorf("manager/id = %q/%q", p.manager, p.serviceID)
	}
	if filepath.ToSlash(p.unitPath) != "/Users/op/Library/LaunchAgents/dev.kman.kman.plist" {
		t.Errorf("plist path = %q", p.unitPath)
	}
	for _, want := range []string{
		"<string>dev.kman.kman</string>",
		"<string>/opt/homebrew/bin/kman</string>",
		"<string>serve</string>",
		"<string>--config-dir</string>",
		"<string>/Users/op/Library/Application Support/kman</string>",
		"<key>RunAtLoad</key>",
		"<key>KeepAlive</key>",
	} {
		if !strings.Contains(p.unitContent, want) {
			t.Errorf("plist lacks %q:\n%s", want, p.unitContent)
		}
	}
	if len(p.commands) == 0 || p.commands[0].name != "launchctl" {
		t.Errorf("launchd commands = %+v", p.commands)
	}

	opts.action = "start"
	opts.system = true
	sysStart, err := buildServicePlan("darwin", opts)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.ToSlash(sysStart.unitPath) != "/Library/LaunchDaemons/dev.kman.kman.plist" {
		t.Errorf("system plist path = %q", sysStart.unitPath)
	}
	if !strings.Contains(strings.Join(sysStart.commands[len(sysStart.commands)-1].args, " "), "system/dev.kman.kman") {
		t.Errorf("system start args = %+v", sysStart.commands)
	}
}

func TestServicePlanWindowsTaskAndSystemService(t *testing.T) {
	userOpts := serviceOptions{
		action:    "install",
		configDir: `C:\Users\op\AppData\Roaming\kman`,
		name:      "kman",
		exePath:   `C:\Program Files\kman\kman.exe`,
	}
	tp, err := buildServicePlan("windows", userOpts)
	if err != nil {
		t.Fatal(err)
	}
	if tp.manager != "schtasks" || tp.serviceID != `\kman\kman` {
		t.Errorf("task manager/id = %q/%q", tp.manager, tp.serviceID)
	}
	for _, want := range []string{
		"<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
		`<Command>C:\Program Files\kman\kman.exe</Command>`,
		`serve --config-dir &#34;C:\Users\op\AppData\Roaming\kman&#34;`,
	} {
		if !strings.Contains(tp.unitContent, want) {
			t.Errorf("task XML lacks %q:\n%s", want, tp.unitContent)
		}
	}
	if len(tp.commands) == 0 || tp.commands[0].name != "schtasks.exe" {
		t.Errorf("task commands = %+v", tp.commands)
	}

	sysOpts := userOpts
	sysOpts.system = true
	sp, err := buildServicePlan("windows", sysOpts)
	if err != nil {
		t.Fatal(err)
	}
	if sp.manager != "sc" || sp.serviceID != "kman" {
		t.Errorf("sc manager/id = %q/%q", sp.manager, sp.serviceID)
	}
	if len(sp.commands) == 0 || sp.commands[0].name != "sc.exe" {
		t.Errorf("sc commands = %+v", sp.commands)
	}
	joined := strings.Join(sp.commands[0].args, " ")
	if !strings.Contains(joined, "create") || !strings.Contains(joined, "binPath=") || !strings.Contains(joined, "start=") {
		t.Errorf("sc create args = %q", joined)
	}
}

func TestServiceLifecycleWithFakeRunner(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("unsupported OS")
	}
	root := t.TempDir()
	cfgDir := filepath.Join(root, "config")
	xdgCfg := filepath.Join(root, "xdg-config")
	env := map[string]string{
		"HOME":            root,
		"XDG_CONFIG_HOME": xdgCfg,
		"XDG_DATA_HOME":   filepath.Join(root, "xdg-data"),
		"APPDATA":         filepath.Join(root, "appdata"),
		"LOCALAPPDATA":    filepath.Join(root, "localappdata"),
	}
	var ran []recordedCmd
	s, stdout, stderr := testSys(t, env)
	s.serviceExec = func(_ context.Context, name string, args ...string) ([]byte, error) {
		ran = append(ran, recordedCmd{name: name, args: args})
		return []byte("active (running)\n"), nil
	}

	// install auto-initializes configDir if missing, writes unit/plist (on Unix), and registers service.
	if code := run(t.Context(), []string{"service", "install", "--config-dir", cfgDir, "--allow-debug"}, s); code != 0 {
		t.Fatalf("service install exited %d:\n%s\n%s", code, stdout, stderr)
	}
	if _, err := os.Stat(filepath.Join(cfgDir, configFile)); err != nil {
		t.Errorf("service install did not auto-init kman.yaml: %v", err)
	}
	if len(ran) == 0 {
		t.Fatal("service install ran no commands")
	}
	if runtime.GOOS == "linux" {
		unitPath := filepath.Join(xdgCfg, "systemd", "user", "kman.service")
		if _, err := os.Stat(unitPath); err != nil {
			t.Errorf("missing systemd unit at %s: %v", unitPath, err)
		}
	}

	for _, action := range []string{"start", "status", "stop", "uninstall"} {
		ran = nil
		sAction, outA, errA := testSys(t, env)
		sAction.serviceExec = s.serviceExec
		if code := run(t.Context(), []string{"service", action, "--config-dir", cfgDir}, sAction); code != 0 {
			t.Fatalf("service %s exited %d:\n%s\n%s", action, code, outA, errA)
		}
		if len(ran) == 0 {
			t.Errorf("service %s ran no commands", action)
		}
	}
	if runtime.GOOS == "linux" {
		unitPath := filepath.Join(xdgCfg, "systemd", "user", "kman.service")
		if _, err := os.Stat(unitPath); !os.IsNotExist(err) {
			t.Errorf("systemd unit still exists after uninstall: %v", err)
		}
	}
}
