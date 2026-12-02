package dashboard

import (
	"context"
	"io"
	"time"

	"github.com/a-h/templ"
)

// A sentence that holds text someone else chose, or a time, is written here and
// not in a template, which would put a space before its full stop.

// A said is a piece of a sentence: kman's own words, text someone else chose, or
// when something happened.
type said struct {
	own, theirs string
	at          *time.Time
}

func own(s string) said     { return said{own: s} }
func theirs(s string) said  { return said{theirs: s} }
func when(t time.Time) said { return said{at: &t} }

// prose is the pieces of a sentence, set side by side.
func prose(parts ...said) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		for _, p := range parts {
			var c templ.Component
			switch {
			case p.theirs != "":
				c = untrusted(p.theirs)
			case p.at != nil:
				c = relTime(*p.at)
			default:
				if _, err := io.WriteString(w, templ.EscapeString(p.own)); err != nil {
					return err
				}
				continue
			}
			if err := c.Render(ctx, w); err != nil {
				return err
			}
		}
		return nil
	})
}

// paragraphOf is a sentence as a paragraph.
func paragraphOf(parts ...said) templ.Component { return element("p", prose(parts...)) }

// element writes one element, of no attributes, around its content.
func element(name string, content templ.Component) templ.Component {
	return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {
		if _, err := io.WriteString(w, "<"+name+">"); err != nil {
			return err
		}
		if err := content.Render(ctx, w); err != nil {
			return err
		}
		_, err := io.WriteString(w, "</"+name+">")
		return err
	})
}
