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
	{"Run", [][2]string{
		{"serve", "run the proxy and the dashboard"},
		{"service", "install, uninstall, start, stop or inspect kman as an OS background service"},
		{"demo", "try kman on a throwaway install with fake traffic and leaks to answer"},
		{"healthcheck", "ask a running kman whether it can serve requests"},
	}},
	{"Maintenance", [][2]string{
		{"reset-password", "mint a one-time browser link to reset the operator password"},
		{"keygen", "print a new master key and store nothing"},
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
// an error.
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

// commandSummaries say what each command does. A command with no entry here
// fails TestEveryCommandIsInTheCLIReference.
var commandSummaries = map[string]string{
	"serve":          "run the proxy and the dashboard",
	"service":        "install, uninstall, start, stop or inspect kman as an OS background service",
	"healthcheck":    "ask a running kman whether it can serve requests; exits 0 when ready, for a container HEALTHCHECK or a monitor",
	"reset-password": "mint a one-time browser link to reset the operator password",
	"demo":           "try kman on a throwaway install with a mock upstream and fake data, which a week of traffic has already filled with leaks to answer",
	"keygen":         "print a new master key and store nothing",
	"version":        "print the version, the commit and the build date; --check asks GitHub for a newer release",
}

func capitalise(s string) string { return strings.ToUpper(s[:1]) + s[1:] }
