package dashboard

import (
	"regexp"
	"strings"
)

// Every action shows the kman command that does the same (ADR 0004), with a
// copy button.

// plainWord is a word a shell takes as it stands, a dashboard path among them.
// Anything else is quoted, as the terminal client does (tui/src/commands.ts).
var plainWord = regexp.MustCompile(`^[A-Za-z0-9_./-][A-Za-z0-9_.:/@-]*$`)

func shellWord(s string) string {
	if plainWord.MatchString(s) {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// commandText is a command as it is shown. A word may hold a name someone else
// chose, so it is quoted for a POSIX shell, and a character that does not show
// is written as its number: pasted, a line break would run a command. Such a
// line is not the command it stands for, and copyable says so.
func commandText(words []string) (line string, copyable bool) {
	quoted := make([]string, len(words))
	copyable = true
	for i, w := range words {
		shown := visible(w)
		copyable = copyable && shown == w
		quoted[i] = shellWord(shown)
	}
	return strings.Join(quoted, " "), copyable
}
