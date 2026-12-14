package admin

import (
	"regexp"
	"strings"
)

// plainWord is a word a POSIX shell takes as it stands, a dashboard path among
// them. Anything else is single-quoted.
var plainWord = regexp.MustCompile(`^[A-Za-z0-9_./-][A-Za-z0-9_.:/@-]*$`)

// ShellWord quotes a word of a command for a POSIX shell, where it needs it.
// Every command kman shows or prints for an operator to paste is quoted with it,
// because a word may hold a name someone else chose.
func ShellWord(s string) string {
	if plainWord.MatchString(s) {
		return s
	}
	return shellQuote(s)
}

// shellQuote quotes s for a POSIX shell.
func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }
