package dashboard

// The kman commands the pages show, each the one that does what its action does
// (ADR 0004): a test runs each beside the action and compares what they leave in
// the audit log (cli_command_test.go). Keys are named by id, which never
// changes and, unlike a name, still finds a revoked key. A section's own
// commands may live beside it.

import "strconv"

// forIncident adds --incident, when the command is done for one.
func forIncident(words []string, incident int64) []string {
	if incident != 0 {
		words = append(words, "--incident", strconv.FormatInt(incident, 10))
	}
	return words
}

func cmdAckIncident(id int64) []string {
	return []string{"kman", "incident", "ack", strconv.FormatInt(id, 10)}
}

// cmdThisWasMe says the operator caused the incident; addSources and
// installWide say what is added as known sources.
func cmdThisWasMe(id int64, addSources, installWide bool) []string {
	words := []string{"kman", "incident", "this-was-me", strconv.FormatInt(id, 10)}
	if addSources {
		words = append(words, "--add-known-sources")
		if installWide {
			words = append(words, "--install-wide")
		}
	}
	return words
}

// cmdResolve ends an incident; as is confirmed or false-positive.
func cmdResolve(id int64, as string) []string {
	return []string{"kman", "incident", "resolve", strconv.FormatInt(id, 10), "--as", as}
}

func cmdDisableKey(key string, incident int64) []string {
	return forIncident([]string{"kman", "key", "disable", key}, incident)
}

func cmdEnableKey(key string) []string { return []string{"kman", "key", "enable", key} }

// cmdRotateKey rotates a key; grace is how long the old secret keeps working,
// such as 24h, and "" for not at all.
func cmdRotateKey(key, grace string, incident int64) []string {
	words := []string{"kman", "key", "rotate", key}
	if grace != "" {
		words = append(words, "--grace", grace)
	}
	return forIncident(words, incident)
}

func cmdRevokeKey(key string, incident int64) []string {
	return forIncident([]string{"kman", "key", "revoke", key}, incident)
}

// cmdCompromise replaces a leaked credential. The new secret is never part of
// it: the command asks for it.
func cmdCompromise(credential string, incident int64) []string {
	return forIncident([]string{"kman", "credential", "compromise", credential}, incident)
}

// cmdAddChannel adds an alert channel. The operator names it; the command asks
// for the address, which is never part of it.
func cmdAddChannel() []string {
	return []string{"kman", "channel", "add", "<name>", "--kind", "slack"}
}

func cmdResetCanary(id string) []string { return []string{"kman", "canary", "reset", id} }

func cmdExposeAddresses() []string {
	return []string{"kman", "settings", "set", "expose_client_addresses", "true"}
}

// auditNarrowed adds the audit log's filters.
func auditNarrowed(words []string, actor, action string) []string {
	if actor != "" {
		words = append(words, "--actor", actor)
	}
	if action != "" {
		words = append(words, "--action", action)
	}
	return words
}

func cmdFollowAudit(actor, action string) []string {
	return auditNarrowed([]string{"kman", "audit", "--follow"}, actor, action)
}

// cmdAuditBefore lists the entries older than the one with id before.
func cmdAuditBefore(before int64, limit int, actor, action string) []string {
	return auditNarrowed([]string{"kman", "audit", "--limit", strconv.Itoa(limit), "--before", strconv.FormatInt(before, 10)}, actor, action)
}

// eventsNarrowed adds the feed's filters; outcome is "", "forwarded" or
// "refused".
func eventsNarrowed(words []string, key, outcome string) []string {
	if key != "" {
		words = append(words, "--key", key)
	}
	if outcome != "" {
		words = append(words, "--"+outcome)
	}
	return words
}

func cmdFollowEvents(key, outcome string) []string {
	return eventsNarrowed([]string{"kman", "events", "--follow"}, key, outcome)
}

// cmdOlderEvents lists the stored events, newest first.
func cmdOlderEvents(limit int, key, outcome string) []string {
	return eventsNarrowed([]string{"kman", "events", "--limit", strconv.Itoa(limit)}, key, outcome)
}

// cmdSetPrice gives a model a price on an upstream. The operator fills in the
// three values; as they stand, the shell takes them as text and kman refuses
// them.
func cmdSetPrice(model, upstream string) []string {
	return []string{"kman", "price", "set", model, "--upstream", upstream, "--input", "<dollars>", "--output", "<dollars>", "--max-output", "<tokens>"}
}
