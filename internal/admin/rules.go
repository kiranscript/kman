package admin

// The names of the detection rules, as an incident's detections carry them. The
// location rules are detect's (a test holds them to it); admin does not import
// detect, so a page that matches a rule name takes it from here.
const (
	RuleNewCountry = "new_country"
	RuleNewASN     = "new_asn"
	RuleNewNetwork = "new_network"
	RuleNewClient  = "new_client"
	// RuleCanary is raised by every use of a canary key.
	RuleCanary = "canary"
	// RuleRetiredSecret is raised by the use of a secret that a rotation
	// replaced.
	RuleRetiredSecret = "retired_secret"
)
