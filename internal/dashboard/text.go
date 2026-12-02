package dashboard

import (
	"context"
	"fmt"
	"io"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/a-h/templ"
)

// Text that someone else may have chosen (a key's name, a path, a model, an
// incident's evidence) is only ever shown through untrusted: escaped, isolated
// so that it cannot reorder the text around it, ignored by htmx, and with every
// character that does not show written as its number.

// A textRun is a stretch of ordinary text, or one character that is written as
// its number.
type textRun struct{ text, number string }

// hides reports whether r would not be seen, or would change how the text
// around it is shown: controls, formatting characters (the bidirectional ones
// and the zero-width ones among them), line and paragraph separators, and the
// fillers that draw nothing.
func hides(r rune) bool {
	switch r {
	case 0x2028, 0x2029, 0x115F, 0x1160, 0x3164, 0xFFA0:
		return true
	}
	return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
}

func textRuns(s string) []textRun {
	var runs []textRun
	start := 0
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		var number string
		switch {
		case r == utf8.RuneError && size == 1:
			number = fmt.Sprintf("⟨byte %02X⟩", s[i])
		case hides(r):
			number = fmt.Sprintf("⟨U+%04X⟩", r)
		}
		if number != "" {
			if start < i {
				runs = append(runs, textRun{text: s[start:i]})
			}
			runs = append(runs, textRun{number: number})
			start = i + size
		}
		i += size
	}
	if start < len(s) {
		runs = append(runs, textRun{text: s[start:]})
	}
	return runs
}

// visible is s with every character that does not show written as its number,
// for a place that takes only text, such as a command.
func visible(s string) string {
	var b strings.Builder
	for _, run := range textRuns(s) {
		b.WriteString(run.text)
		b.WriteString(run.number)
	}
	return b.String()
}

// untrusted shows text that someone else may have chosen. It is written here
// and not in a template, which would add space between the runs.
func untrusted(s string) templ.Component {
	return templ.ComponentFunc(func(_ context.Context, w io.Writer) error {
		var b strings.Builder
		b.WriteString(`<bdi hx-disable class="untrusted">`)
		for _, run := range textRuns(s) {
			if run.number != "" {
				b.WriteString(`<span class="hidden-char" title="A character that does not show, written as its number">` +
					templ.EscapeString(run.number) + `</span>`)
			} else {
				b.WriteString(templ.EscapeString(run.text))
			}
		}
		b.WriteString(`</bdi>`)
		_, err := io.WriteString(w, b.String())
		return err
	})
}

// words is a line of a page that is not markup, as a component.
func words(s string) templ.Component { return untrusted(s) }
