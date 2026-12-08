package dashboard

// The response checklist of an incident (issue #16): seen it, was this you,
// contain, replace the secret, did the real credential leak, close it. A
// canary's is shorter: seen it, find what else leaked, close it.

import (
	"encoding/json"
	"time"

	"github.com/a-h/templ"

	"github.com/kiranscript/kman/internal/admin"
)

// A response is one step as it stands: whether it is done, what is true of it,
// and the actions it offers now.
type response struct {
	title string
	done  bool
	// closed says the step can no longer be taken, and why.
	closed bool
	says   templ.Component
	offers []offer
}

// An offer is an action a step can start: the button that opens its
// confirmation.
type offer struct {
	action, label string
	danger        bool
}

// steps works out the checklist from the incident's state.
func (p *incidentPage) responses() []response {
	if p.canary != nil {
		return []response{p.seen(), p.planted(), p.close()}
	}
	return []response{p.seen(), p.wasThisYou(), p.contain(), p.replace(), p.leaked(), p.close()}
}

// oldSecretOnly says all the incident saw is the use of secrets already rotated
// out. kman refuses those, and the secret in use is another: containing and
// replacing are not what answers it, and rotating would end the secret the apps
// hold.
func (p *incidentPage) oldSecretOnly() bool {
	return len(p.detail.Rules) == 1 && p.detail.Rules[0] == admin.RuleRetiredSecret
}

// falsePositive says the operator has said nothing was wrong.
func (p *incidentPage) falsePositive() bool {
	return p.detail.Resolution == "false_positive"
}

const nothingToDo = "You said this was you, so there is nothing to do here."

func (p *incidentPage) seen() response {
	r := response{title: "Seen it"}
	switch {
	case p.detail.AcknowledgedAt != nil:
		r.done = true
		r.says = byWhom("Acknowledged by ", p.detail.AcknowledgedBy, "", p.detail.AcknowledgedAt)
	case p.resolved():
		r.closed, r.says = true, line("Resolved without being acknowledged.")
	default:
		r.says = line("Say you are on it. Repeats stop alerting; a higher severity or a new rule still alerts.")
		if p.canary != nil {
			r.says = line("Say you are on it. " + p.canaryAlerts())
		}
		r.offers = []offer{{action: "acknowledge", label: "Acknowledge"}}
	}
	return r
}

func (p *incidentPage) wasThisYou() response {
	r := response{title: "Was this you?"}
	switch {
	case p.falsePositive():
		r.done = true
		r.says = byWhom("Yes: resolved as a false positive by ", p.detail.ResolvedBy, "", p.detail.ResolvedAt)
	case p.detail.Resolution == "confirmed":
		r.done, r.says = true, line("No: resolved as confirmed.")
	case p.resolved():
		r.closed, r.says = true, line("The incident expired without an answer.")
	case p.oldSecretOnly():
		r.says = line("An app or machine of yours that still has the old secret? Give it the new one, and say so. If it is not yours, someone has a copy: find where they could have read it.")
		r.offers = []offer{{action: "this-was-me", label: "Yes, this was me"}}
	default:
		r.says = line("A new office, server, VPN or program of yours? If so, say so. If not, contain the key.")
		r.offers = []offer{{action: "this-was-me", label: "Yes, this was me"}}
	}
	return r
}

// oldSecretWorksUntil is when the secret a rotation replaced stops working, if
// it still does: the rotation was given a grace period that is not over.
func (p *incidentPage) oldSecretWorksUntil() (time.Time, bool) {
	rotation, ok := p.action("key.rotate")
	var after struct {
		PreviousValidUntil time.Time `json:"previous_valid_until"`
	}
	if !ok || json.Unmarshal(rotation.After, &after) != nil || !after.PreviousValidUntil.After(p.now) {
		return time.Time{}, false
	}
	return after.PreviousValidUntil, true
}

func (p *incidentPage) contain() response {
	r := response{title: "Contain it"}
	disable := offer{action: "disable", label: "Disable the key", danger: true}
	_, rotated := p.action("key.rotate")
	until, grace := p.oldSecretWorksUntil()
	switch {
	case p.key.Status == admin.KeyRevoked:
		r.done, r.says = true, line("The key is revoked: kman refuses every request with it, for good.")
	case p.key.Status == admin.KeyDisabled:
		r.done, r.says = true, line("The key is disabled: kman refuses every request with it.")
		r.offers = []offer{{action: "enable", label: "Enable the key"}}
	case grace:
		r.says = paragraphOf(own("The old secret still works until " + exactTime(until) + ", for whoever holds it. Disable the key to stop it now: that stops the new secret too, until you enable the key."))
		r.offers = []offer{disable}
	case rotated:
		r.done, r.says = true, line("The old secret was replaced, and no longer works.")
	case p.falsePositive():
		r.closed, r.says = true, line(nothingToDo)
	case p.oldSecretOnly():
		r.closed, r.says = true, line("Nothing to stop: kman already refuses the old secret. Disable the key only if you think the secret your apps use now leaked too.")
		r.offers = []offer{disable}
	case p.resolved():
		r.says = line("The key can still be used. Disable it if it should not be: you can enable it again.")
		r.offers = []offer{disable}
	default:
		r.says = line("Stop the key now. You can enable it again, and the incident stays open.")
		r.offers = []offer{disable}
	}
	return r
}

func (p *incidentPage) replace() response {
	r := response{title: "Replace the secret"}
	if e, ok := p.action("key.revoke"); ok {
		r.done, r.says = true, byWhom("Revoked by ", e.Actor, "", &e.Time)
		return r
	}
	if p.key.Status == admin.KeyRevoked {
		r.done, r.says = true, line("The key is revoked.")
		return r
	}
	if e, ok := p.action("key.rotate"); ok {
		r.done, r.says = true, byWhom("Rotated by ", e.Actor, "", &e.Time)
		return r
	}
	if p.falsePositive() {
		r.closed, r.says = true, line(nothingToDo)
		return r
	}
	if p.oldSecretOnly() {
		r.closed, r.says = true, line("It has been replaced. Rotating again would end the secret your apps use now: do it only if that one leaked too. Revoke to end the key.")
	} else if p.resolved() {
		r.says = line("The key can still be used. Rotate it to give your app a new secret and keep the key and its history, or revoke it to end the key.")
	} else {
		r.says = line("Rotate to give your app a new secret and keep the key and its history. Revoke to end the key. Either resolves the incident as confirmed.")
	}
	r.offers = []offer{{action: "rotate", label: "Rotate the key"}, {action: "revoke", label: "Revoke the key", danger: true}}
	return r
}

func (p *incidentPage) leaked() response {
	r := response{title: "Did the real credential leak?"}
	if p.credential == nil {
		r.closed, r.says = true, line("The key’s credential is no longer in kman.")
		return r
	}
	_, here := p.action("credential.compromise")
	if replaced := p.credential.RotatedAt; here || (replaced != nil && replaced.After(p.detail.OpenedAt)) {
		r.done, r.says = true, replacedCredential(p.credential.Name, replaced)
		return r
	}
	if p.falsePositive() {
		r.closed, r.says = true, line(nothingToDo)
		return r
	}
	r.says = askLeaked(p.credential.Name, p.credential.Upstream)
	r.offers = []offer{{action: "compromise", label: "Replace the leaked credential", danger: true}}
	return r
}

func (p *incidentPage) planted() response {
	r := response{title: "Find what else leaked", says: plantedAt(p.canary.Planted)}
	r.done = p.resolved()
	return r
}

func (p *incidentPage) close() response {
	r := response{title: "Close it"}
	if p.resolved() {
		r.done = true
		r.says = p.closing()
		return r
	}
	r.says = line("When you have answered it, say how it ended.")
	r.offers = []offer{{action: "resolve", label: "Resolve this incident"}}
	return r
}

// checklistSteps lays the responses out: what is done, the one to take now, those
// after it, and those passed over.
func (p *incidentPage) checklistSteps() []step {
	responses := p.responses()
	current := -1
	switch {
	case !p.resolved():
		// The first step not done after the last that is.
		last := -1
		for i, r := range responses[:len(responses)-1] {
			if r.done {
				last = i
			}
		}
		for i := last + 1; i < len(responses); i++ {
			if !responses[i].done && !responses[i].closed {
				current = i
				break
			}
		}
	case p.canary == nil && !p.falsePositive():
		// Once resolved, whether the real credential leaked is still to be answered.
		if i := 4; !responses[i].done && !responses[i].closed {
			current = i
		}
	}
	steps := make([]step, len(responses))
	for i, r := range responses {
		state := stepAhead
		switch {
		case r.done:
			state = stepDone
		case i == current:
			state = stepCurrent
		case p.resolved() || r.closed:
			state = stepSkipped
		case i < current:
			state = stepPassed
		}
		steps[i] = step{title: r.title, state: state, body: stepBody(p, r, state == stepCurrent)}
	}
	return steps
}
