package main

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"os"
	"path"
	"strings"
)

type serviceOptions struct {
	action     string
	configDir  string
	dataDir    string
	name       string
	system     bool
	allowDebug bool
	exePath    string
	homeDir    string
	xdgConfig  string
	uid        string
}

type serviceCmd struct {
	name        string
	args        []string
	ignoreError bool
}

type servicePlan struct {
	manager     string // "systemd", "launchd", "schtasks", "sc"
	serviceID   string
	unitPath    string
	unitContent string
	unitMode    os.FileMode
	commands    []serviceCmd
}

func validateServiceName(name string) error {
	if name == "" || len(name) > 64 {
		return errors.New("service --name must be 1..64 characters")
	}
	for i, r := range name {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') ||
			(i > 0 && (r == '-' || r == '_' || r == '.'))
		if !ok {
			return fmt.Errorf("service --name %q may contain only letters, digits, '-', '_', and '.'", name)
		}
	}
	if strings.Contains(name, "..") {
		return fmt.Errorf("service --name %q may not contain '..'", name)
	}
	return nil
}

func buildServicePlan(goos string, opts serviceOptions) (servicePlan, error) {
	if opts.name == "" {
		opts.name = "kman"
	}
	if err := validateServiceName(opts.name); err != nil {
		return servicePlan{}, err
	}
	switch opts.action {
	case "install", "uninstall", "start", "stop", "status":
	default:
		return servicePlan{}, fmt.Errorf("unknown service action %q", opts.action)
	}
	switch goos {
	case "linux":
		return buildLinuxServicePlan(opts)
	case "darwin":
		return buildDarwinServicePlan(opts)
	case "windows":
		return buildWindowsServicePlan(opts)
	default:
		return servicePlan{}, fmt.Errorf("kman service is not supported on %s", goos)
	}
}

func buildLinuxServicePlan(opts serviceOptions) (servicePlan, error) {
	unitName := opts.name + ".service"
	var unitPath string
	var baseArgs []string
	wantedBy := "default.target"
	if opts.system {
		unitPath = path.Join("/etc/systemd/system", unitName)
		wantedBy = "multi-user.target"
	} else {
		cfgBase := opts.xdgConfig
		if cfgBase == "" || !path.IsAbs(cfgBase) {
			if opts.homeDir == "" {
				return servicePlan{}, errors.New("$HOME or $XDG_CONFIG_HOME is required for user systemd services")
			}
			cfgBase = path.Join(opts.homeDir, ".config")
		}
		unitPath = path.Join(cfgBase, "systemd/user", unitName)
		baseArgs = []string{"--user"}
	}

	execParts := []string{quoteSystemdArg(opts.exePath), "serve", "--config-dir", quoteSystemdArg(opts.configDir)}
	if opts.allowDebug {
		execParts = append(execParts, "--allow-debug")
	}
	unit := fmt.Sprintf(`[Unit]
Description=kman key manager and LLM proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=%s
Restart=on-failure
RestartSec=5s
UMask=0077
LimitCORE=0

[Install]
WantedBy=%s
`, strings.Join(execParts, " "), wantedBy)

	ctl := func(ignore bool, extra ...string) serviceCmd {
		return serviceCmd{name: "systemctl", args: append(append([]string(nil), baseArgs...), extra...), ignoreError: ignore}
	}
	var cmds []serviceCmd
	switch opts.action {
	case "install":
		cmds = []serviceCmd{ctl(false, "daemon-reload"), ctl(false, "enable", unitName)}
	case "uninstall":
		cmds = []serviceCmd{ctl(true, "disable", "--now", unitName), ctl(false, "daemon-reload")}
	case "start":
		cmds = []serviceCmd{ctl(false, "start", unitName)}
	case "stop":
		cmds = []serviceCmd{ctl(false, "stop", unitName)}
	case "status":
		cmds = []serviceCmd{ctl(false, "status", "--no-pager", unitName)}
	}
	return servicePlan{
		manager:     "systemd",
		serviceID:   unitName,
		unitPath:    unitPath,
		unitContent: unit,
		unitMode:    0o644,
		commands:    cmds,
	}, nil
}

func quoteSystemdArg(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return `"` + s + `"`
}

func buildDarwinServicePlan(opts serviceOptions) (servicePlan, error) {
	label := "dev.kman." + opts.name
	var unitPath, domain, logDir string
	if opts.system {
		unitPath = path.Join("/Library/LaunchDaemons", label+".plist")
		domain = "system"
		logDir = "/var/log"
	} else {
		if opts.homeDir == "" {
			return servicePlan{}, errors.New("$HOME is required for macOS LaunchAgents")
		}
		if opts.uid == "" {
			return servicePlan{}, errors.New("current UID is required for launchd user domain")
		}
		unitPath = path.Join(opts.homeDir, "Library/LaunchAgents", label+".plist")
		domain = "gui/" + opts.uid
		logDir = path.Join(opts.homeDir, "Library/Logs")
	}

	progArgs := []string{opts.exePath, "serve", "--config-dir", opts.configDir}
	if opts.allowDebug {
		progArgs = append(progArgs, "--allow-debug")
	}
	var argsBuf strings.Builder
	for _, a := range progArgs {
		argsBuf.WriteString("\t\t<string>")
		argsBuf.WriteString(xmlEscape(a))
		argsBuf.WriteString("</string>\n")
	}

	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>%s</string>
	<key>ProgramArguments</key>
	<array>
%s	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>StandardOutPath</key>
	<string>%s</string>
	<key>StandardErrorPath</key>
	<string>%s</string>
</dict>
</plist>
`, xmlEscape(label), argsBuf.String(), xmlEscape(path.Join(logDir, opts.name+".log")), xmlEscape(path.Join(logDir, opts.name+".err.log")))

	target := domain + "/" + label
	var cmds []serviceCmd
	switch opts.action {
	case "install":
		cmds = []serviceCmd{
			{name: "launchctl", args: []string{"bootout", target}, ignoreError: true},
			{name: "launchctl", args: []string{"bootstrap", domain, unitPath}},
		}
	case "uninstall":
		cmds = []serviceCmd{
			{name: "launchctl", args: []string{"bootout", target}, ignoreError: true},
		}
	case "start":
		cmds = []serviceCmd{
			{name: "launchctl", args: []string{"bootstrap", domain, unitPath}, ignoreError: true},
			{name: "launchctl", args: []string{"kickstart", "-k", target}},
		}
	case "stop":
		cmds = []serviceCmd{
			{name: "launchctl", args: []string{"bootout", target}},
		}
	case "status":
		cmds = []serviceCmd{
			{name: "launchctl", args: []string{"print", target}},
		}
	}
	return servicePlan{
		manager:     "launchd",
		serviceID:   label,
		unitPath:    unitPath,
		unitContent: plist,
		unitMode:    0o644,
		commands:    cmds,
	}, nil
}

func buildWindowsServicePlan(opts serviceOptions) (servicePlan, error) {
	if opts.system {
		binCmd := fmt.Sprintf(`"%s" serve --config-dir "%s"`, opts.exePath, opts.configDir)
		if opts.allowDebug {
			binCmd += " --allow-debug"
		}
		var cmds []serviceCmd
		switch opts.action {
		case "install":
			cmds = []serviceCmd{
				{name: "sc.exe", args: []string{"create", opts.name, "binPath=", binCmd, "start=", "auto", "DisplayName=", "kman (" + opts.name + ")"}},
			}
		case "uninstall":
			cmds = []serviceCmd{
				{name: "sc.exe", args: []string{"stop", opts.name}, ignoreError: true},
				{name: "sc.exe", args: []string{"delete", opts.name}},
			}
		case "start":
			cmds = []serviceCmd{{name: "sc.exe", args: []string{"start", opts.name}}}
		case "stop":
			cmds = []serviceCmd{{name: "sc.exe", args: []string{"stop", opts.name}}}
		case "status":
			cmds = []serviceCmd{{name: "sc.exe", args: []string{"query", opts.name}}}
		}
		return servicePlan{
			manager:   "sc",
			serviceID: opts.name,
			commands:  cmds,
		}, nil
	}

	taskName := `\kman\` + opts.name
	serveArgs := fmt.Sprintf(`serve --config-dir "%s"`, opts.configDir)
	if opts.allowDebug {
		serveArgs += " --allow-debug"
	}
	taskXML := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%s</Command>
      <Arguments>%s</Arguments>
    </Exec>
  </Actions>
</Task>
`, xmlEscape(opts.exePath), xmlEscape(serveArgs))

	var cmds []serviceCmd
	switch opts.action {
	case "install":
		// Caller substitutes the temporary XML path into {{XML}}.
		cmds = []serviceCmd{
			{name: "schtasks.exe", args: []string{"/Create", "/TN", taskName, "/XML", "{{XML}}", "/F"}},
		}
	case "uninstall":
		cmds = []serviceCmd{
			{name: "schtasks.exe", args: []string{"/End", "/TN", taskName}, ignoreError: true},
			{name: "schtasks.exe", args: []string{"/Delete", "/TN", taskName, "/F"}},
		}
	case "start":
		cmds = []serviceCmd{{name: "schtasks.exe", args: []string{"/Run", "/TN", taskName}}}
	case "stop":
		cmds = []serviceCmd{{name: "schtasks.exe", args: []string{"/End", "/TN", taskName}}}
	case "status":
		cmds = []serviceCmd{{name: "schtasks.exe", args: []string{"/Query", "/TN", taskName, "/V", "/FO", "LIST"}}}
	}
	return servicePlan{
		manager:     "schtasks",
		serviceID:   taskName,
		unitContent: taskXML,
		commands:    cmds,
	}, nil
}

func xmlEscape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}
