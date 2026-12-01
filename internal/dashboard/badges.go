package dashboard

// Severities and states are told apart by an icon and a word, never by colour
// alone.

// A severity is an incident's or a detection's, as the admin API names it.
type severity string

const (
	severityCritical severity = "critical"
	severityHigh     severity = "high"
	severityMedium   severity = "medium"
	severityLow      severity = "low"
)

// A look is how a badge is shown.
type look struct {
	tone  string // a class: tone-<tone>
	icon  iconName
	label string
}

var severityLooks = map[severity]look{
	severityCritical: {"critical", iconCritical, "Critical"},
	severityHigh:     {"high", iconHigh, "High"},
	severityMedium:   {"medium", iconMedium, "Medium"},
	severityLow:      {"low", iconLow, "Low"},
}

func (s severity) look() look {
	if l, ok := severityLooks[s]; ok {
		return l
	}
	return look{"neutral", iconRing, visible(string(s))}
}

// A state is what an incident, a key or a canary is doing.
type state string

const (
	stateOpen          state = "open"
	stateAcknowledged  state = "acknowledged"
	stateQuiet         state = "quiet"
	stateConfirmed     state = "confirmed"
	stateFalsePositive state = "false_positive"
	stateExpired       state = "expired"
	stateActive        state = "active"
	stateDisabled      state = "disabled"
	stateRevoked       state = "revoked"
	stateArmed         state = "armed"
	stateFired         state = "fired"
	stateAtRisk        state = "at_risk"
	stateExpiredKey    state = "key_expired" // a key past its expiry, whatever its status
)

var stateLooks = map[state]look{
	stateOpen:          {"bad", iconDot, "Open"},
	stateAcknowledged:  {"warn", iconHalf, "Acknowledged"},
	stateQuiet:         {"neutral", iconPause, "Quiet"},
	stateConfirmed:     {"neutral", iconCheckRing, "Resolved: confirmed"},
	stateFalsePositive: {"neutral", iconCheck, "Resolved: false positive"},
	stateExpired:       {"neutral", iconClock, "Resolved: expired"},
	stateActive:        {"good", iconCheckRing, "Active"},
	stateDisabled:      {"warn", iconPause, "Disabled"},
	stateRevoked:       {"neutral", iconBlocked, "Revoked"},
	stateArmed:         {"info", iconShield, "Armed"},
	stateFired:         {"bad", iconBolt, "Fired"},
	stateAtRisk:        {"warn", iconHigh, "At risk"},
	stateExpiredKey:    {"neutral", iconClock, "Expired"},
}

func (s state) look() look {
	if l, ok := stateLooks[s]; ok {
		return l
	}
	return look{"neutral", iconRing, visible(string(s))}
}
