package admin

import (
	"testing"

	"github.com/kiranscript/kman/internal/detect"
)

// The rule names the dashboard matches are the detector's.
func TestTheRuleNamesAreTheDetectors(t *testing.T) {
	for _, c := range []struct{ got, want string }{
		{RuleNewCountry, detect.RuleNewCountry}, {RuleNewASN, detect.RuleNewASN},
		{RuleNewNetwork, detect.RuleNewNetwork}, {RuleNewClient, detect.RuleNewClient},
		{RuleRetiredSecret, detect.RuleRetiredSecret},
	} {
		if c.got != c.want {
			t.Errorf("%q, want the detector's %q", c.got, c.want)
		}
	}
}
