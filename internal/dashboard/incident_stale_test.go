package dashboard

// Security review of v0.3.0, finding S-2: "This was me" adds the places an
// incident has seen when it is made, not the places its confirmation listed. A
// thief who uses the key from somewhere new while the operator reads the
// confirmation would have that place made known, and so silenced, by the
// operator's own click.

import (
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

func TestThisWasMeAddsOnlyWhatItsConfirmationListed(t *testing.T) {
	for _, option := range []string{"/this-was-me", "/this-was-me/every-key"} {
		t.Run(option, func(t *testing.T) {
			d, o, k, path := leaked(t)
			action, form := confirmed(t, o, path+option)
			checkReads(t, confirmationOn(o.get(path+option).body), "Country FR")

			// The key is used from somewhere else before the operator confirms.
			d.fire(k.Key.ID, "new_country", store.SeverityHigh, time.Second, newCountry("RU"))
			before := d.actions()

			got := o.post(action, form)
			if got.status < 400 {
				t.Errorf("confirming a list that is out of date was answered %d", got.status)
			}
			checkReads(t, got.body, "That was not done", "saw something new")
			if sources := d.knownSources(); len(sources) != 0 {
				t.Errorf("known sources were added that no confirmation listed: %v", sources)
			}
			if made := newActions(d, before); len(made) != 0 {
				t.Errorf("the refused confirmation changed the install: %v", made)
			}
			if !strings.Contains(readable(paneOf(o.get(path).body)), "Open") {
				t.Error("the incident was resolved by a refused confirmation")
			}

			// Opened again, the confirmation lists what the incident saw now,
			// and what it lists is what it adds.
			checkReads(t, confirmationOn(o.get(path+option).body), "Country FR", "Country RU")
			changed(t, act(t, o, path+option), path, "known sources added")
			if sources := d.knownSources(); len(sources) < 2 {
				t.Errorf("the second confirmation added %v", sources)
			}
		})
	}
}
