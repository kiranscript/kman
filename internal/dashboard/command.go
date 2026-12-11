package dashboard

import (
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

// Every action shows the kman command that does the same (ADR 0004), with a
// copy button.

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
		quoted[i] = admin.ShellWord(shown)
	}
	return strings.Join(quoted, " "), copyable
}
