package admin

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// PreviewWindow is how far back a policy preview looks.
const PreviewWindow = CallersWindow

// maxPreviewed is the most forwarded requests a preview reads, the newest.
const maxPreviewed = 100_000

// The proxy's refusals a preview counts (SPEC §6): what a policy holds against
// what a request asks for.
const (
	RefusedPath      = "path_not_allowed"
	RefusedModel     = "model_not_allowed"
	RefusedUnmetered = "unmetered_request"
	RefusedPrice     = "unknown_model_price"
)

// PolicyPreviewRequest asks what a policy would refuse of what a key sends.
type PolicyPreviewRequest struct {
	ID     string          `json:"-" path:"id"`
	Policy json.RawMessage `json:"policy" doc:"The policy to judge, as the update of a key takes it."`
}

// PolicyPreview is what a policy would refuse of the requests a key was
// forwarded lately and its policy now does not. The proxy's own rules judge
// them. Who sent a request, how often and what a cap has left are not judged.
type PolicyPreview struct {
	KeyID    string            `json:"key_id"`
	Since    time.Time         `json:"since" doc:"The requests judged were forwarded from this time on."`
	Requests int64             `json:"requests" doc:"How many of them the policy would refuse."`
	Refused  []RefusedRequests `json:"refused" doc:"Those requests by why they would be refused, the most first."`
	Partial  bool              `json:"partial,omitempty" doc:"The key sent more than the preview reads, so only the newest were judged and the counts are at least these."`
}

// RefusedRequests are the requests a policy would refuse for one reason.
type RefusedRequests struct {
	Code      string `json:"code" doc:"The error code the app would get: unmetered_request, unknown_model_price, model_not_allowed or path_not_allowed."`
	Operation string `json:"operation,omitempty" doc:"The requests' method and path, for unmetered_request and path_not_allowed."`
	Model     string `json:"model,omitempty" doc:"The model they asked for, for unknown_model_price and model_not_allowed."`
	Requests  int64  `json:"requests"`
}

// PreviewKeyPolicy says what a policy would refuse of what the key has been
// sending. It reads and changes nothing.
func (s *Service) PreviewKeyPolicy(ctx context.Context, req PolicyPreviewRequest) (PolicyPreview, error) {
	out := PolicyPreview{KeyID: req.ID, Since: s.now().Add(-PreviewWindow), Refused: []RefusedRequests{}}
	version, next, err := s.normalizePolicy(req.Policy)
	if err != nil {
		return out, err
	}
	var key store.VirtualKey
	var upstream string
	var sent []store.RequestShape
	err = s.read(ctx, func(tx *store.Tx) error {
		var err error
		if key, err = tx.Key(req.ID); err != nil {
			return fromStore(err, "key "+req.ID)
		}
		if key.CredentialID == "" { // a canary forwards nothing
			return nil
		}
		credential, err := tx.Credential(key.CredentialID)
		if err != nil {
			return err
		}
		upstream = credential.UpstreamID
		sent, out.Partial, err = tx.ForwardedShapes(key.ID, out.Since, maxPreviewed)
		return err
	})
	if err != nil || s.tryPolicy == nil || len(sent) == 0 {
		return out, err
	}
	refusedNow, refusedAfter := s.tryPolicy(upstream, key.PolicyVersion, key.PolicyJSON), s.tryPolicy(upstream, version, next)
	counts := map[RefusedRequests]int64{}
	for _, shape := range sent {
		method, path, _ := strings.Cut(shape.Operation, " ")
		code := refusedAfter(method, path, shape.Model)
		if code == "" || refusedNow(method, path, shape.Model) != "" {
			continue
		}
		group := RefusedRequests{Code: code}
		switch code {
		case RefusedPath, RefusedUnmetered:
			group.Operation = withoutQuery(shape.Operation)
		case RefusedModel, RefusedPrice:
			group.Model = shape.Model
		default:
			continue
		}
		counts[group] += shape.Requests
		out.Requests += shape.Requests
	}
	for group, n := range counts {
		group.Requests = n
		out.Refused = append(out.Refused, group)
	}
	slices.SortFunc(out.Refused, func(a, b RefusedRequests) int {
		return cmp.Or(cmp.Compare(b.Requests, a.Requests), cmp.Compare(a.Code, b.Code), cmp.Compare(a.Operation, b.Operation), cmp.Compare(a.Model, b.Model))
	})
	return out, nil
}
