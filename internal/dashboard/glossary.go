package dashboard

import (
	"strconv"
	"strings"
	"sync/atomic"
)

// glossary explains the project's words where a page uses them, in plain
// language. Each is a term of GLOSSARY.md, which a test holds it to.
var glossary = map[string]string{
	"Virtual key":           "The secret an app sends to kman instead of the provider's own key. It is shown once; kman keeps only a hash of it.",
	"Key id":                "The part of a virtual key that is not secret. It names the key in logs, alerts and pages.",
	"Canary key":            "A key planted where a leak would find it. It forwards nothing, and any use of it raises an alert.",
	"Address lock":          "The networks and countries a key may be used from. A request from anywhere else is refused.",
	"Upstream":              "The service that requests are forwarded to.",
	"Credential":            "The real secret for an upstream. kman holds it and never shows it to apps.",
	"Credential compromise": "The response to a leaked provider key: kman replaces it and rotates every virtual key that uses it.",
	"Rotation":              "Giving a key a new secret. The key keeps its id, its spend and its history.",
	"Grace period":          "How long the previous secret still works after a rotation.",
	"Retired secret":        "A previous secret whose grace period is over. It no longer works. kman keeps its hash for 30 days, and does not yet tell you if someone uses it.",
	"Detection":             "One rule firing once for a key, with what it saw.",
	"Incident":              "The open case for one key. It gathers the key's detections until you resolve it.",
	"Known source":          "A place or client you have said is yours, so that using a key from it raises nothing new.",
	"This was me":           "The answer to an incident you caused. It resolves the incident as a false positive.",
	"Place":                 "Where a key has been used from: a country, a network operator or a network.",
	"Client":                "The program that calls a key, as it names itself, such as curl/8. It proves nothing about who is calling.",
	"Baseline":              "What normal use of a key looks like.",
	"Learning period":       "The time after a key's first request during which kman only learns what is normal.",
	"Spend cap":             "A hard daily or monthly limit. Requests that would pass it are refused.",
	"Soft budget":           "A spend level that raises a warning and refuses nothing.",
	"Key at risk":           "A key whose settings would make a leak cost more: open to any address, without a spend cap, close to it, or about to expire.",
	"Admin token":           "The secret you manage kman with.",
	"Audit log":             "The record of every change made to this install, each with who made it.",
}

// hintID numbers the hints a run draws, so that two on one page, or one a live
// update brings, never share an id.
var hintID atomic.Uint64

func newHintID() string { return "hint-" + strconv.FormatUint(hintID.Add(1), 10) }

// lower is a glossary term as it reads within a sentence.
func lower(term string) string { return strings.ToLower(term) }
