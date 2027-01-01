package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// recordedPlans is what this build would write and run for each kman service
// command. The TypeScript server must write and run the same (#318), because a
// service that one build installed is started, stopped and removed by the other.
var recordedPlans = filepath.Join("..", "..", "server", "src", "cmd", "testdata", "service-plans.json")

// TestTheRecordedServicePlansAreCurrent fails when the recorded plans are not
// what this build does. Rewrite them with
//
//	go test ./cmd/kman -run RecordedServicePlans -update
func TestTheRecordedServicePlansAreCurrent(t *testing.T) {
	type options struct {
		Action     string `json:"action"`
		ConfigDir  string `json:"configDir"`
		Name       string `json:"name"`
		System     bool   `json:"system"`
		AllowDebug bool   `json:"allowDebug"`
		Exe        string `json:"exe"`
		Home       string `json:"home"`
		XDGConfig  string `json:"xdgConfig"`
		UID        string `json:"uid"`
	}
	type command struct {
		Name        string   `json:"name"`
		Args        []string `json:"args"`
		IgnoreError bool     `json:"ignoreError"`
	}
	type plan struct {
		Manager  string    `json:"manager"`
		ID       string    `json:"id"`
		File     string    `json:"file"`
		Content  string    `json:"content"`
		Commands []command `json:"commands"`
	}
	type recorded struct {
		System  string  `json:"platform"`
		Options options `json:"options"`
		Plan    *plan   `json:"plan,omitempty"`
		Error   string  `json:"error,omitempty"`
	}
	var all []recorded
	add := func(goos string, o options) {
		r := recorded{System: map[string]string{"windows": "win32"}[goos], Options: o}
		if r.System == "" {
			r.System = goos
		}
		p, err := buildServicePlan(goos, serviceOptions{action: o.Action, configDir: o.ConfigDir, name: o.Name, system: o.System,
			allowDebug: o.AllowDebug, exePath: o.Exe, homeDir: o.Home, xdgConfig: o.XDGConfig, uid: o.UID})
		if err != nil {
			r.Error = err.Error()
		} else {
			r.Plan = &plan{Manager: p.manager, ID: p.serviceID, File: p.unitPath, Content: p.unitContent, Commands: []command{}}
			for _, c := range p.commands {
				r.Plan.Commands = append(r.Plan.Commands, command{Name: c.name, Args: c.args, IgnoreError: c.ignoreError})
			}
		}
		all = append(all, r)
	}
	plain := map[string]options{
		"linux":   {ConfigDir: "/home/op/.config/kman", Name: "kman", Exe: "/usr/local/bin/kman", Home: "/home/op"},
		"darwin":  {ConfigDir: "/Users/op/.config/kman", Name: "kman", Exe: "/opt/homebrew/bin/kman", Home: "/Users/op", UID: "501"},
		"windows": {ConfigDir: `C:\Users\op\AppData\Roaming\kman`, Name: "kman", Exe: `C:\Users\op\AppData\Local\Programs\kman\kman.exe`},
	}
	for _, goos := range []string{"linux", "darwin", "windows"} {
		for _, action := range []string{"install", "uninstall", "start", "stop", "status"} {
			for _, system := range []bool{false, true} {
				o := plain[goos]
				o.Action, o.System = action, system
				add(goos, o)
			}
		}
		odd := plain[goos]
		odd.Action, odd.AllowDebug, odd.Name = "install", true, "kman-2.b_c"
		odd.ConfigDir = "/srv/a \"b\" & <c>'s \\ 100%\t\u00fc"
		odd.Exe = "/opt/k m&n/\"kman\"\\x"
		odd.Home = "/home/o & p/"
		odd.XDGConfig = "/home/o & p//conf/../cfg/"
		add(goos, odd)
		odd.System = true
		add(goos, odd)
	}
	o := plain["linux"]
	o.Action, o.XDGConfig = "install", "not/absolute"
	add("linux", o)
	o.Home = ""
	add("linux", o)
	o = plain["darwin"]
	o.Action, o.Home = "install", ""
	add("darwin", o)
	for _, name := range []string{"-x", "a b", "a..b", "\u00fc", "a/b", string(bytes.Repeat([]byte("a"), 65))} {
		o := plain["linux"]
		o.Action, o.Name = "status", name
		add("linux", o)
	}

	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(all); err != nil {
		t.Fatal(err)
	}
	if *updateCLIReference {
		if err := os.WriteFile(recordedPlans, b.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(recordedPlans)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(b.Bytes(), bytes.ReplaceAll(want, []byte("\r\n"), []byte("\n"))) { // a Windows checkout may have CRLF
		t.Errorf("%s is stale: run go test ./cmd/kman -run RecordedServicePlans -update", recordedPlans)
	}
}
