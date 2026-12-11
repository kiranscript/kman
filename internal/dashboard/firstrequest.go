package dashboard

// Waiting for an app's first request: what kman has seen of a new key, from its
// stored events.

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

// firstRequestEvents bounds the events read to find the first that got through.
const firstRequestEvents = 1000

type firstRequest struct {
	// worked is the earliest request that got through, nil while none has.
	worked *admin.Event
	// older says there are more requests than were read, so worked may not be
	// the first.
	older bool
	// failed is the latest request that did not get through, while none has.
	failed *admin.Event
}

func (s *Server) readFirstRequest(ctx context.Context, keyID string) (firstRequest, error) {
	var first firstRequest
	page, err := s.auth.Events(ctx, admin.EventQuery{Key: keyID, Limit: firstRequestEvents})
	if err != nil {
		return first, err
	}
	first.older = page.More
	// Newest first.
	for i := len(page.Events) - 1; i >= 0; i-- {
		if e := page.Events[i]; e.Kind == admin.EventForwarded && e.RefusalCode == "" && e.Status < 400 {
			first.worked = &e
			return first, nil
		}
	}
	if len(page.Events) > 0 {
		first.failed = &page.Events[0]
	}
	return first, nil
}

// refusalAdvice is what to do about a request kman refused, by its code.
var refusalAdvice = map[string]string{
	"invalid_key":          "kman did not accept the secret. Check that your app has the whole key, and the new one if you have rotated it.",
	"path_not_allowed":     "The upstream does not allow that request. Check that your app uses the base URL above.",
	"model_not_allowed":    "The key does not allow that model. Its page shows what it allows.",
	"address_not_allowed":  "The key does not allow the address your app called from.",
	"key_disabled":         "The key is disabled. Enable it on its page.",
	"key_expired":          "The key has expired. Create a new one.",
	"key_revoked":          "The key is revoked. Create a new one.",
	"unknown_model_price":  "kman has no price for that model, and the key has a cap on spend or models. Needs attention shows how to set one.",
	"unmetered_request":    "kman cannot count what that request costs, and the key has a cap on spend.",
	"spend_cap_reached":    "That request would take the key over its spend cap. Its page shows the cap and what is spent.",
	"rate_limited":         "Your app sends requests faster than the key allows. Wait, and send one again.",
	"request_too_large":    "The request is larger than kman accepts.",
	"upstream_unavailable": "kman could not reach the provider. Check the upstream’s base URL, and that the provider is up.",
}

func adviceFor(code string) string {
	if advice := refusalAdvice[code]; advice != "" {
		return advice
	}
	return "The key’s page says more."
}

// answerAdvice is what to do about a request the provider answered with an error.
func answerAdvice(status int) string {
	switch status {
	case 401, 403:
		return "The provider did not accept its key. Check that step 2 holds the right one; kman credential update replaces it."
	case 404:
		return "The provider found nothing there. Check that your app uses the base URL above."
	}
	return "That answer is the provider’s own. Check the request, and send one again."
}

// caller is what an event's request called itself.
func caller(e admin.Event) said {
	switch e.Client {
	case "", "none", "unknown":
		return own("an app that sent no name")
	}
	return theirs(e.Client)
}
