package cli

import (
	"fmt"
	"io"
	"strings"
)

// subEntry is one subcommand of a command such as key, and what it does.
type subEntry struct{ name, what string }

// subGroup is subcommands that go together. A group with no title prints no
// heading.
type subGroup struct {
	title   string
	entries []subEntry
}

// subHelp is what `kman <command> --help` says of the commands that have
// subcommands: each with a line of its own, in groups where a command has many.
// subs in run.go checks a command's list against it.
var subHelp = map[string][]subGroup{
	"key": {
		{"Make and look at keys", []subEntry{
			{"create", "make a virtual key for an app, and show its secret once"},
			{"list", "list the keys and their state"},
			{"show", "show one key: its policy, spend and caps"},
		}},
		{"See where a key is used", []subEntry{
			{"places", "the countries, networks and clients a key has been used from"},
			{"callers", "who called a key in the last 7 days"},
			{"clients", "the client addresses a key was used from (needs expose_client_addresses)"},
			{"rotations", "when the key's secret was replaced, and until when the old one works"},
		}},
		{"Change a key", []subEntry{
			{"update", "change a key's note, tags, expiry or policy"},
			{"disable", "stop a key working until you enable it again"},
			{"enable", "let a disabled key work again"},
			{"revoke", "end a key for good"},
			{"rotate", "give a key a new secret, keeping its history"},
		}},
	},
	"upstream": {
		{"", []subEntry{
			{"add", "add an upstream, from a preset or by hand"},
			{"list", "list the upstreams"},
			{"show", "show one upstream and the base URL to give an app"},
			{"update", "change an upstream's settings"},
			{"rm", "remove an upstream"},
			{"sync", "bring an upstream up to the newer preset this kman holds"},
			{"presets", "list the upstreams kman has presets for"},
		}},
	},
	"credential": {{"", []subEntry{
		{"add", "store an upstream credential, sealed"},
		{"update", "change a credential's name, or replace its secret"},
		{"rm", "remove a credential"},
		{"compromise", "answer a leaked credential: replace it and rotate every key on it"},
	}}},
	"canary": {{"", []subEntry{
		{"create", "plant a key nobody should use"},
		{"list", "list the canaries"},
		{"show", "show one canary and where it was planted"},
		{"update", "change where a canary was planted, its tags or ignore list"},
		{"reset", "arm a canary again after it fired"},
	}}},
	"incident": {{"", []subEntry{
		{"show", "show an incident: what was seen, and what was done"},
		{"ack", "acknowledge an incident, so its repeats stop alerting"},
		{"resolve", "end an incident, as confirmed or a false positive"},
		{"this-was-me", "say you caused it, and optionally trust the places it saw"},
	}}},
	"known-source": {{"", []subEntry{
		{"add", "say a network, country, ASN or client is legitimate"},
		{"list", "list the known sources"},
		{"rm", "remove a known source"},
	}}},
	"channel": {{"", []subEntry{
		{"add", "add a Slack or webhook alert channel"},
		{"list", "list the alert channels"},
		{"test", "send a test alert to a channel"},
		{"rm", "remove an alert channel"},
	}}},
	"admin-token": {{"", []subEntry{
		{"create", "make an admin token for another person or machine"},
		{"list", "list the admin tokens"},
		{"rotate", "replace an admin token's secret"},
		{"revoke", "stop an admin token working"},
	}}},
	"price": {{"", []subEntry{
		{"list", "list the price table"},
		{"set", "override one model's price"},
		{"rm", "remove a price override"},
		{"import", "load price overrides from a file"},
	}}},
	"settings": {{"", []subEntry{
		{"get", "show settings"},
		{"set", "change settings"},
	}}},
}

// writeSubHelp prints the usage line of a command with subcommands, then each
// subcommand with what it does.
func writeSubHelp(w io.Writer, command, usage string) {
	fmt.Fprintf(w, "usage: kman %s %s\n", command, usage)
	width := 0
	for _, g := range subHelp[command] {
		for _, e := range g.entries {
			width = max(width, len(e.name))
		}
	}
	for _, g := range subHelp[command] {
		fmt.Fprintln(w)
		if g.title != "" {
			fmt.Fprintln(w, g.title)
		}
		for _, e := range g.entries {
			fmt.Fprintf(w, "  %s%s  %s\n", e.name, strings.Repeat(" ", width-len(e.name)), e.what)
		}
	}
	fmt.Fprintf(w, "\nkman %s <subcommand> --help says what a subcommand takes.\n", command)
}

// IsHelp is a request for help: the one test every kman command, and the entry
// point before one is chosen, use.
func IsHelp(arg string) bool {
	return arg == "-h" || arg == "--help" || arg == "-help" || arg == "help"
}
