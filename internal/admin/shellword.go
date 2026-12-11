package admin

import (
	"regexp"
)

// plainWord is a word a POSIX shell takes as it stands, a dashboard path among
// them. Anything else is quoted, as the terminal client does (tui/src/commands.ts).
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
