package dashboard

// The confirmations of a canary's own actions: arming it again, and revoking it
// (which is a key's action, said in a canary's words).

import (
	"strconv"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

func resetConfirmation(t keyTarget) confirmation {
	c := t.confirmation("reset")
	c.fields = nil // the command takes no incident
	what := t.label()
	if t.key.Name == "" {
		what = "the canary " + t.canaryName()
	}
	c.title, c.submit = "Arm "+what+" again?", "Arm again"
	c.does = []string{"Arms the canary again. Its next use raises a critical alert at once.",
		"Do this once nobody else can read the place it is planted: whoever read it still has the key."}
	c.spares = []string{"What it recorded of its use stays.", "What you planted does not change: it is the same key."}
	if t.incident != 0 {
		c.spares = append(c.spares, "Incident "+strconv.FormatInt(t.incident, 10)+" stays open: resolve it on its page.")
	}
	c.undo = "It cannot be set back to fired. Nothing is lost: its history stays."
	c.command = cmdResetCanary(t.key.ID)
	return c
}

func revokeCanaryConfirmation(t keyTarget) confirmation {
	c := t.confirmation("revoke")
	c.title, c.submit, c.danger = "Revoke the canary "+strings.TrimSpace(t.canaryName())+"?", "Revoke permanently", true
	c.does = []string{"Ends the canary for good: a use of it is refused as revoked, and raises nothing."}
	if t.incident != 0 {
		c.does = append(c.does, resolves(t.incident))
	}
	c.spares = []string{"What it recorded of its use stays.", "No other key and no credential is touched.",
		"What you planted can be left where it is or removed: it is dead either way."}
	c.undo = "A revoked canary can never be armed again. Plant a new one instead."
	c.command = cmdRevokeKey(t.key.ID, t.incident)
	// Typed is the name or the id, never the place it was planted.
	c.typedName = admin.KeyLabel(t.key.Name, "", t.key.ID)
	return c
}
