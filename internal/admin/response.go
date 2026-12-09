package admin

// The response checklist of an incident (issue #16): seen it, was this you,
// contain, replace the secret, did the real credential leak, close it. A canary's
// is shorter: seen it, find what else leaked, close it.
//
// The state of the checklist is worked out here, once, for the dashboard and the
// terminal client: what is done, what is closed to the operator and why, which
// step is the one to take now, and which actions each step offers. What each
// says is theirs to word.

import (
	"encoding/json"
	"slices"
	"time"
)

// The steps of a checklist, by the name each is known by.
const (
	StepSeen    = "seen"
	StepWasMe   = "was-this-you"
	StepContain = "contain"
	StepReplace = "replace"
	StepLeaked  = "leaked"
	StepPlanted = "planted"
	StepClose   = "close"
)

// What a step offers is an incident action, by the name of its path in the
// dashboard.
const (
	OfferAcknowledge = "acknowledge"
	OfferThisWasMe   = "this-was-me"
	OfferDisable     = "disable"
	OfferEnable      = "enable"
	OfferRotate      = "rotate"
	OfferRevoke      = "revoke"
	OfferCompromise  = "compromise"
	OfferResolve     = "resolve"
)

// How a step stands.
const (
	StateDone    = "done"
	StateCurrent = "current" // the one to take now
	StateAhead   = "ahead"   // can be done, after the current one
	StatePassed  = "passed"  // before the current step, and left undone
	StateSkipped = "skipped" // no longer to be taken
)

// What is true of a step, which tells a client what to say of it (ResponseStep.Why).
const (
	WhyOpen           = "open"
	WhyAcknowledged   = "acknowledged"
	WhyUnacknowledged = "resolved_unacknowledged"
	WhyFalsePositive  = "false_positive"
	WhyConfirmed      = "confirmed"
	WhyExpired        = "expired"
	WhyOldSecret      = "old_secret"
	WhyRevoked        = "revoked"
	WhyDisabled       = "disabled"
	WhyGrace          = "grace"
	WhyRotated        = "rotated"
	WhyResolved       = "resolved"
	WhyNoCredential   = "no_credential"
	WhyReplaced       = "replaced"
)

// ResponseInput is what an incident's checklist is worked out from.
type ResponseInput struct {
	Incident IncidentDetail
	// Key is the incident's key.
	Key Key
	// Canary says the incident is a canary's.
	Canary bool
	// Credential is the key's, nil when it has none or it is deleted.
	Credential *Credential
	Now        time.Time
}

// ResponseStep is one step as it stands.
type ResponseStep struct {
	// ID is one of the Step constants.
	ID string `json:"id"`
	// State is one of the State constants.
	State string `json:"state"`
	Done  bool   `json:"done"`
	// Closed says the step can no longer be taken.
	Closed bool `json:"closed,omitempty"`
	// Why says what is true of the step, one of the Why constants.
	Why string `json:"why"`
	// Offers are the actions the step offers now.
	Offers []string `json:"offers,omitempty"`
	// By and At say who did a step that is done, and when, where an operator did.
	By string     `json:"by,omitempty"`
	At *time.Time `json:"at,omitempty"`
	// Until is when the old secret stops working, for a contain step in its grace.
	Until *time.Time `json:"until,omitempty"`
}

// Offered says the step offers the action.
func (s ResponseStep) Offered(action string) bool { return slices.Contains(s.Offers, action) }

// OldSecretOnly says all the incident saw is the use of secrets already rotated
// out. kman refuses those, and the secret in use is another: containing and
// replacing are not what answers it, and rotating would end the secret the apps
// hold.
func (in ResponseInput) OldSecretOnly() bool {
	return len(in.Incident.Rules) == 1 && in.Incident.Rules[0] == RuleRetiredSecret
}

func (in ResponseInput) resolved() bool { return in.Incident.State == IncidentResolved }

func (in ResponseInput) falsePositive() bool {
	return in.Incident.Resolution == ResolutionFalsePositive
}

// action is the latest entry the timeline holds of one of the actions, if any.
func (in ResponseInput) action(actions ...string) (AuditEntry, bool) {
	for i := len(in.Incident.Actions) - 1; i >= 0; i-- {
		if slices.Contains(actions, in.Incident.Actions[i].Action) {
			return in.Incident.Actions[i], true
		}
	}
	return AuditEntry{}, false
}

// oldSecretWorksUntil is when the secret a rotation replaced stops working, if it
// still does: the rotation was given a grace period that is not over.
func (in ResponseInput) oldSecretWorksUntil() (time.Time, bool) {
	rotation, ok := in.action("key.rotate")
	var after struct {
		PreviousValidUntil time.Time `json:"previous_valid_until"`
	}
	if !ok || json.Unmarshal(rotation.After, &after) != nil || !after.PreviousValidUntil.After(in.Now) {
		return time.Time{}, false
	}
	return after.PreviousValidUntil, true
}

// ResponseChecklist works out the checklist of an incident from its state: what
// is done, the one step to take now, those after it, and those passed over.
func ResponseChecklist(in ResponseInput) []ResponseStep {
	steps := []ResponseStep{in.seen()}
	if in.Canary {
		steps = append(steps, in.planted())
	} else {
		steps = append(steps, in.wasThisYou(), in.contain(), in.replace(), in.leaked())
	}
	steps = append(steps, in.close())
	current := -1
	switch {
	case !in.resolved():
		// The first step not done after the last that is.
		last := -1
		for i, s := range steps[:len(steps)-1] {
			if s.Done {
				last = i
			}
		}
		for i := last + 1; i < len(steps); i++ {
			if !steps[i].Done && !steps[i].Closed {
				current = i
				break
			}
		}
	case !in.Canary && !in.falsePositive():
		// Once resolved, whether the real credential leaked is still to be answered.
		if i := slices.IndexFunc(steps, func(s ResponseStep) bool { return s.ID == StepLeaked }); !steps[i].Done && !steps[i].Closed {
			current = i
		}
	}
	for i := range steps {
		s := &steps[i]
		switch {
		case s.Done:
			s.State = StateDone
		case i == current:
			s.State = StateCurrent
		case in.resolved() || s.Closed:
			s.State = StateSkipped
		case i < current:
			s.State = StatePassed
		default:
			s.State = StateAhead
		}
	}
	return steps
}

func (in ResponseInput) seen() ResponseStep {
	s := ResponseStep{ID: StepSeen, Why: WhyOpen}
	switch {
	case in.Incident.AcknowledgedAt != nil:
		s.Done, s.Why, s.By, s.At = true, WhyAcknowledged, in.Incident.AcknowledgedBy, in.Incident.AcknowledgedAt
	case in.resolved():
		s.Closed, s.Why = true, WhyUnacknowledged
	default:
		s.Offers = []string{OfferAcknowledge}
	}
	return s
}

func (in ResponseInput) wasThisYou() ResponseStep {
	s := ResponseStep{ID: StepWasMe, Why: WhyOpen}
	switch {
	case in.falsePositive():
		s.Done, s.Why, s.By, s.At = true, WhyFalsePositive, in.Incident.ResolvedBy, in.Incident.ResolvedAt
	case in.Incident.Resolution == "confirmed":
		s.Done, s.Why = true, WhyConfirmed
	case in.resolved():
		s.Closed, s.Why = true, WhyExpired
	case in.OldSecretOnly():
		s.Why, s.Offers = WhyOldSecret, []string{OfferThisWasMe}
	default:
		s.Offers = []string{OfferThisWasMe}
	}
	return s
}

func (in ResponseInput) contain() ResponseStep {
	s := ResponseStep{ID: StepContain, Why: WhyOpen}
	_, rotated := in.action("key.rotate")
	until, grace := in.oldSecretWorksUntil()
	switch {
	case in.Key.Status == KeyRevoked:
		s.Done, s.Why = true, WhyRevoked
	case in.Key.Status == KeyDisabled:
		s.Done, s.Why, s.Offers = true, WhyDisabled, []string{OfferEnable}
	case grace:
		s.Why, s.Until, s.Offers = WhyGrace, &until, []string{OfferDisable}
	case rotated:
		s.Done, s.Why = true, WhyRotated
	case in.falsePositive():
		s.Closed, s.Why = true, WhyFalsePositive
	case in.OldSecretOnly():
		s.Closed, s.Why, s.Offers = true, WhyOldSecret, []string{OfferDisable}
	case in.resolved():
		s.Why, s.Offers = WhyResolved, []string{OfferDisable}
	default:
		s.Offers = []string{OfferDisable}
	}
	return s
}

func (in ResponseInput) replace() ResponseStep {
	s := ResponseStep{ID: StepReplace, Why: WhyOpen}
	if e, ok := in.action("key.revoke"); ok {
		s.Done, s.Why, s.By, s.At = true, WhyRevoked, e.Actor, &e.Time
		return s
	}
	if in.Key.Status == KeyRevoked {
		s.Done, s.Why = true, WhyRevoked
		return s
	}
	if e, ok := in.action("key.rotate"); ok {
		s.Done, s.Why, s.By, s.At = true, WhyRotated, e.Actor, &e.Time
		return s
	}
	if in.falsePositive() {
		s.Closed, s.Why = true, WhyFalsePositive
		return s
	}
	switch {
	case in.OldSecretOnly():
		s.Closed, s.Why = true, WhyOldSecret
	case in.resolved():
		s.Why = WhyResolved
	}
	s.Offers = []string{OfferRotate, OfferRevoke}
	return s
}

func (in ResponseInput) leaked() ResponseStep {
	s := ResponseStep{ID: StepLeaked, Why: WhyOpen}
	if in.Credential == nil {
		s.Closed, s.Why = true, WhyNoCredential
		return s
	}
	_, here := in.action("credential.compromise")
	if replaced := in.Credential.RotatedAt; here || (replaced != nil && replaced.After(in.Incident.OpenedAt)) {
		s.Done, s.Why, s.At = true, WhyReplaced, replaced
		return s
	}
	if in.falsePositive() {
		s.Closed, s.Why = true, WhyFalsePositive
		return s
	}
	s.Offers = []string{OfferCompromise}
	return s
}

func (in ResponseInput) planted() ResponseStep {
	return ResponseStep{ID: StepPlanted, Why: WhyOpen, Done: in.resolved()}
}

func (in ResponseInput) close() ResponseStep {
	s := ResponseStep{ID: StepClose, Why: WhyOpen}
	if in.resolved() {
		s.Done, s.Why = true, WhyResolved
		return s
	}
	s.Offers = []string{OfferResolve}
	return s
}
