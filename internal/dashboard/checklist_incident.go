package dashboard

// The response checklist of an incident (issue #16): seen it, was this you,
// contain, replace the secret, did the real credential leak, close it. A
// canary's is shorter: seen it, find what else leaked, close it. What is done,
// closed and offered is worked out by admin.ResponseChecklist, which the terminal
// client prints too; this file words each step.

import (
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

// input is what the checklist is worked out from.
func (p *incidentPage) input() admin.ResponseInput {
	return admin.ResponseInput{Incident: p.detail, Key: p.key, Canary: p.canary != nil, Credential: p.credential, Now: p.now}
}

// stepStates is the checklist's state, which admin works out.
func (p *incidentPage) stepStates() []admin.ResponseStep { return admin.ResponseChecklist(p.input()) }

// oldSecretOnly says all the incident saw is the use of secrets already rotated
// out. kman refuses those, and the secret in use is another: containing and
// replacing are not what answers it, and rotating would end the secret the apps
// hold.
func (p *incidentPage) oldSecretOnly() bool { return p.input().OldSecretOnly() }

// falsePositive says the operator has said nothing was wrong.
func (p *incidentPage) falsePositive() bool {
	return p.detail.Resolution == "false_positive"
}

const nothingToDo = "You said this was you, so there is nothing to do here."

// offerLabels are the buttons of the actions a step offers.
var offerLabels = map[string]offer{
	admin.OfferAcknowledge: {action: admin.OfferAcknowledge, label: "Acknowledge"},
	admin.OfferThisWasMe:   {action: admin.OfferThisWasMe, label: "Yes, this was me"},
	admin.OfferDisable:     {action: admin.OfferDisable, label: "Disable the key", danger: true},
	admin.OfferEnable:      {action: admin.OfferEnable, label: "Enable the key"},
	admin.OfferRotate:      {action: admin.OfferRotate, label: "Rotate the key"},
	admin.OfferRevoke:      {action: admin.OfferRevoke, label: "Revoke the key", danger: true},
	admin.OfferCompromise:  {action: admin.OfferCompromise, label: "Replace the leaked credential", danger: true},
	admin.OfferResolve:     {action: admin.OfferResolve, label: "Resolve this incident"},
}

// responses words the checklist: each step as it stands.
func (p *incidentPage) responses() []response {
	var out []response
	for _, st := range p.stepStates() {
		r := response{done: st.Done, closed: st.Closed}
		for _, o := range st.Offers {
			r.offers = append(r.offers, offerLabels[o])
		}
		switch st.ID {
		case admin.StepSeen:
			r.title, r.says = "Seen it", p.sayWhenSeen(st)
		case admin.StepWasMe:
			r.title, r.says = "Was this you?", p.sayWasThisYou(st)
		case admin.StepContain:
			r.title, r.says = "Contain it", p.sayContain(st)
		case admin.StepReplace:
			r.title, r.says = "Replace the secret", p.sayReplace(st)
		case admin.StepLeaked:
			r.title, r.says = "Did the real credential leak?", p.sayLeaked(st)
		case admin.StepPlanted:
			r.title, r.says = "Find what else leaked", plantedAt(p.canary.Planted)
		case admin.StepClose:
			r.title, r.says = "Close it", p.sayClose(st)
		}
		out = append(out, r)
	}
	return out
}

func (p *incidentPage) sayWhenSeen(st admin.ResponseStep) templ.Component {
	switch st.Why {
	case admin.WhyAcknowledged:
		return byWhom("Acknowledged by ", st.By, "", st.At)
	case admin.WhyUnacknowledged:
		return line("Resolved without being acknowledged.")
	case admin.WhyOpen:
		if p.canary != nil {
			return line("Say you are on it. " + p.canaryAlerts())
		}
	}
	return line("Say you are on it. Repeats stop alerting; a higher severity or a new rule still alerts.")
}

func (p *incidentPage) sayWasThisYou(st admin.ResponseStep) templ.Component {
	switch st.Why {
	case admin.WhyFalsePositive:
		return byWhom("Yes: resolved as a false positive by ", st.By, "", st.At)
	case admin.WhyConfirmed:
		return line("No: resolved as confirmed.")
	case admin.WhyExpired:
		return line("The incident expired without an answer.")
	case admin.WhyOldSecret:
		return line("An app or machine of yours that still has the old secret? Give it the new one, and say so. If it is not yours, someone has a copy: find where they could have read it.")
	}
	return line("A new office, server, VPN or program of yours? If so, say so. If not, contain the key.")
}

func (p *incidentPage) sayContain(st admin.ResponseStep) templ.Component {
	switch st.Why {
	case admin.WhyRevoked:
		return line("The key is revoked: kman refuses every request with it, for good.")
	case admin.WhyDisabled:
		return line("The key is disabled: kman refuses every request with it.")
	case admin.WhyGrace:
		return paragraphOf(own("The old secret still works until " + exactTime(*st.Until) + ", for whoever holds it. Disable the key to stop it now: that stops the new secret too, until you enable the key."))
	case admin.WhyRotated:
		return line("The old secret was replaced, and no longer works.")
	case admin.WhyFalsePositive:
		return line(nothingToDo)
	case admin.WhyOldSecret:
		return line("Nothing to stop: kman already refuses the old secret. Disable the key only if you think the secret your apps use now leaked too.")
	case admin.WhyResolved:
		return line("The key can still be used. Disable it if it should not be: you can enable it again.")
	}
	return line("Stop the key now. You can enable it again, and the incident stays open.")
}

func (p *incidentPage) sayReplace(st admin.ResponseStep) templ.Component {
	switch st.Why {
	case admin.WhyRevoked:
		if st.By != "" {
			return byWhom("Revoked by ", st.By, "", st.At)
		}
		return line("The key is revoked.")
	case admin.WhyRotated:
		return byWhom("Rotated by ", st.By, "", st.At)
	case admin.WhyFalsePositive:
		return line(nothingToDo)
	case admin.WhyOldSecret:
		return line("It has been replaced. Rotating again would end the secret your apps use now: do it only if that one leaked too. Revoke to end the key.")
	case admin.WhyResolved:
		return line("The key can still be used. Rotate it to give your app a new secret and keep the key and its history, or revoke it to end the key.")
	}
	return line("Rotate to give your app a new secret and keep the key and its history. Revoke to end the key. Either resolves the incident as confirmed.")
}

func (p *incidentPage) sayLeaked(st admin.ResponseStep) templ.Component {
	switch st.Why {
	case admin.WhyNoCredential:
		return line("The key’s credential is no longer in kman.")
	case admin.WhyReplaced:
		return replacedCredential(p.credential.Name, st.At)
	case admin.WhyFalsePositive:
		return line(nothingToDo)
	}
	return askLeaked(p.credential.Name, p.credential.Upstream)
}

func (p *incidentPage) sayClose(st admin.ResponseStep) templ.Component {
	if st.Why == admin.WhyResolved {
		return p.closing()
	}
	return line("When you have answered it, say how it ended.")
}

// checklistSteps lays the responses out: what is done, the one to take now, those
// after it, and those passed over.
func (p *incidentPage) checklistSteps() []step {
	responses := p.responses()
	states := p.stepStates()
	steps := make([]step, len(responses))
	for i, r := range responses {
		state := map[string]stepState{
			admin.StateDone: stepDone, admin.StateCurrent: stepCurrent, admin.StateAhead: stepAhead,
			admin.StatePassed: stepPassed, admin.StateSkipped: stepSkipped,
		}[states[i].State]
		steps[i] = step{title: r.title, state: state, body: stepBody(p, r, state == stepCurrent)}
	}
	return steps
}
