package main

import (
	"flag"
	"fmt"
	"io"
	"strings"
)

// helpGroups is what `kman --help` prints: every command, in the group a
// beginner would look for it in, with a line on what it does. A command with no
// entry here, or an entry for a command that does not exist, fails
// TestHelpListsEveryCommandOnceInItsGroup.
var helpGroups = []struct {
	title    string
	commands [][2]string
}{
	{"Setup", [][2]string{
		{"init", "set up an install: config, master key, data directory and your admin token"},
		{"serve", "run the proxy and the admin API"},
		{"service", "install, uninstall, start, stop or inspect kman as an OS background service"},
		{"demo", "try kman on a throwaway install with fake traffic and leaks to answer"},
		{"upstream", "add, list, show, update or remove the upstreams kman forwards to"},
		{"credential", "add, update or remove the real upstream credentials kman holds"},
		{"login", "save an admin URL and token for the commands on this machine"},
		{"logout", "remove the saved admin URL and token"},
	}},
	{"Keys", [][2]string{
		{"key", "create, show, rotate, disable or revoke the virtual keys your apps use"},
		{"canary", "plant keys nobody should use, which raise a critical alert when anyone does"},
		{"exposure", "list the keys that would be easy to abuse if they leaked, with the fix for each"},
		{"scan", "find kman keys in files, offline, and say which key each is"},
	}},
	{"Watching", [][2]string{
		{"dashboard", "open the web dashboard, signed in by a single-use link"},
		{"events", "list recent requests, or follow them live"},
		{"audit", "list the audit log, or export it"},
		{"channel", "add, list, test or remove the Slack or webhook channels that alerts go to"},
		{"known-source", "say which networks, countries, ASNs and clients are legitimate"},
	}},
	{"Incidents", [][2]string{
		{"incidents", "list the open cases, one for each key whose detection rules fired"},
		{"incident", "show, acknowledge or resolve an incident, or say this was you"},
	}},
	{"Maintenance", [][2]string{
		{"settings", "get or set the install's settings"},
		{"price", "list the price table, and set, remove or import price overrides"},
		{"admin-token", "create, list, rotate or revoke admin tokens"},
		{"reset-password", "mint a one-time browser link to reset the operator password"},
		{"backup", "write a consistent copy of the database while kman runs"},
		{"restore", "replace the database with a backup, with the server stopped"},
		{"prune", "delete old events, usage and alerts"},
		{"rekey", "replace the master key and the data key, with the server stopped"},
		{"keygen", "print a new master key and store nothing"},
		{"geoip", "download the GeoIP databases that country locks and events read"},
		{"version", "print the version and build date; --check asks GitHub for a newer release"},
	}},
}

// writeHelp prints every command, grouped, each with what it does.
func writeHelp(w io.Writer) {
	width := 0
	for _, g := range helpGroups {
		for _, c := range g.commands {
			width = max(width, len(c[0]))
		}
	}
	fmt.Fprintln(w, "usage: kman <command> [flags]")
	for _, g := range helpGroups {
		fmt.Fprintf(w, "\n%s\n", g.title)
		for _, c := range g.commands {
			fmt.Fprintf(w, "  %s%s  %s\n", c[0], strings.Repeat(" ", width-len(c[0])), c[1])
		}
	}
	fmt.Fprint(w, "\nkman <command> --help says what a command takes.\n"+
		"kman on its own initializes if needed, runs the server in the foreground, and opens the dashboard (or opens it if already running). kman --no-open leaves the browser closed.\n")
}

// parseFlags parses a command's flags. A request for help prints it and is not
// an error, as for the commands that talk to a running kman.
func parseFlags(fs *flag.FlagSet, args []string, usage, what string, s *sys) (ok bool, code int) {
	fs.Usage = func() {
		fmt.Fprintf(s.stderr, "usage: kman %s\n%s.\n", usage, capitalise(what))
		fs.PrintDefaults()
	}
	switch err := fs.Parse(args); {
	case err == nil:
		return true, 0
	case err == flag.ErrHelp:
		return false, 0
	}
	return false, 1
}

// offlineSummaries say what the commands main runs itself do. A command with no
// entry here fails TestEveryCommandIsInTheCLIReference. The CLI reference and the
// usage of the commands main runs itself use them.
var offlineSummaries = map[string]string{
	"init":    "set up an install: the config, the master key, the data directory and the owner admin token",
	"serve":          "run the proxy and the admin API",
	"service":        "install, uninstall, start, stop or inspect kman as an OS background service",
	"reset-password": "mint a one-time browser link to reset the operator password",
	"keygen":  "print a new master key and store nothing",
	"rekey":   "replace the master key and the data key, with the server stopped",
	"restore": "replace the database with a backup, with the server stopped",
	"version": "print the version, the commit and the build date; --check asks GitHub for a newer release",
	"geoip":   "download the DB-IP Lite GeoIP databases that country locks and events read (the one command that reaches DB-IP)",
	"demo":    "try kman on a throwaway install with a mock upstream and fake data, which a week of traffic has already filled with leaks to answer",
	"scan":    "find kman keys in files, offline, and say which key each is",
}

func capitalise(s string) string { return strings.ToUpper(s[:1]) + s[1:] }
