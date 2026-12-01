package dashboard

// Canaries, under Keys: the list of them, with where each is planted, how it
// stands and when it was last used. A canary's own page is its key's page.

import (
	"cmp"
	"context"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/kiranscript/kman/internal/admin"
)

const canariesPath = "/ui/keys/canaries"

// canaryAdmin names the commands the pages of canaries use, besides those of a
// key's page.
type canaryAdmin interface {
	ListCanaries(context.Context) (admin.CanaryList, error)
	CreateCanary(context.Context, admin.CreateCanaryRequest) (admin.CreatedCanary, error)
	ResetCanary(context.Context, admin.CanaryRef) (admin.Canary, error)
}

// canaryRows are the canaries as the page lists them. The templates name the
// admin service's types through names such as this, so that none of them holds
// the module's path.
type canaryRows = admin.CanaryList

// canaryRank is where a canary's state puts it in the list.
var canaryRank = map[string]int{admin.CanaryFired: 0, admin.CanaryArmed: 1, admin.CanaryRevoked: 2}

func (s *Server) readCanaries(ctx context.Context) (admin.CanaryList, error) {
	list, err := s.auth.ListCanaries(ctx)
	if err != nil {
		return list, err
	}
	slices.SortStableFunc(list.Canaries, func(a, b admin.Canary) int {
		return cmp.Or(canaryRank[a.State]-canaryRank[b.State],
			cmp.Compare(keyLabel(a.Name, a.ID), keyLabel(b.Name, b.ID)), cmp.Compare(a.ID, b.ID))
	})
	return list, nil
}

// originWords is where a canary's use came from, in a line, and "" when nothing
// is known of it.
func originWords(o *admin.CanaryOrigin) string {
	if o == nil {
		return ""
	}
	var parts []string
	if o.Country != "" {
		parts = append(parts, o.Country)
	}
	if o.ASN != 0 {
		parts = append(parts, asLabel(strconv.FormatInt(o.ASN, 10), o.ASOrg))
	}
	if o.Client != "" {
		parts = append(parts, o.Client)
	}
	if o.Address != "" {
		parts = append(parts, o.Address)
	}
	return strings.Join(parts, " · ")
}

// canaryUse is a line on when a canary was used.
func canaryUse(c admin.Canary) []said {
	if c.LastFiredAt == nil {
		return []said{own("Never used")}
	}
	parts := []said{own("Last fired "), when(*c.LastFiredAt), own(" · " + counted(c.Fires, "use"))}
	if from := originWords(c.LastUse); from != "" {
		parts = append(parts, own(" · last from "), theirs(from))
	}
	return parts
}

// canaryCounts says how many canaries are watching, and how many of those have
// fired.
func canaryCounts(canaries []admin.Canary) (watching, fired int) {
	for _, c := range canaries {
		if c.State != admin.CanaryRevoked {
			watching++
		}
		if c.State == admin.CanaryFired {
			fired++
		}
	}
	return watching, fired
}

// joined is a list in a line.
func joined(list []string) string { return strings.Join(list, ", ") }

func canaryNumber(n int) string {
	if n == 1 {
		return "1 canary"
	}
	return strconv.Itoa(n) + " canaries"
}

func (s *Server) canariesView(r *http.Request) (view, error) {
	list, err := s.readCanaries(r.Context())
	if err != nil {
		return view{}, err
	}
	return view{title: "Canaries", pane: canariesPane(list)}, nil
}
