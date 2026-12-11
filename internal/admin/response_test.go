package admin_test

import (
	"encoding/json"
	"slices"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

var responseNow = time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)

func standardIncident() admin.ResponseInput {
	return admin.ResponseInput{
		Incident:   admin.IncidentDetail{Incident: admin.Incident{ID: 1, State: "open", Rules: []string{"new_country"}, OpenedAt: responseNow.Add(-time.Hour)}},
		Key:        admin.Key{ID: "abcd1234", Status: "active"},
		Credential: &admin.Credential{ID: "cr_1", Name: "main"},
		Now:        responseNow,
	}
}

// states is each step's id and state, in order.
func states(steps []admin.ResponseStep) []string {
	var out []string
	for _, s := range steps {
		out = append(out, s.ID+":"+s.State)
	}
	return out
}

func TestAnOpenIncidentsChecklistStartsAtSeenIt(t *testing.T) {
	steps := admin.ResponseChecklist(standardIncident())
	want := []string{"seen:current", "was-this-you:ahead", "contain:ahead", "replace:ahead", "leaked:ahead", "close:ahead"}
	if got := states(steps); !slices.Equal(got, want) {
		t.Fatalf("steps = %v, want %v", got, want)
	}
	if !steps[0].Offered(admin.OfferAcknowledge) || !steps[3].Offered(admin.OfferRotate) || !steps[3].Offered(admin.OfferRevoke) || !steps[5].Offered(admin.OfferResolve) {
		t.Errorf("offers = %+v", steps)
	}
}

func TestACanarysChecklistIsShorter(t *testing.T) {
	in := standardIncident()
	in.Canary, in.Credential = true, nil
	if got, want := states(admin.ResponseChecklist(in)), []string{"seen:current", "planted:ahead", "close:ahead"}; !slices.Equal(got, want) {
		t.Fatalf("steps = %v, want %v", got, want)
	}
	ack := responseNow
	in.Incident.AcknowledgedAt, in.Incident.AcknowledgedBy = &ack, "admin"
	if got, want := states(admin.ResponseChecklist(in)), []string{"seen:done", "planted:current", "close:ahead"}; !slices.Equal(got, want) {
		t.Fatalf("after acknowledging, steps = %v, want %v", got, want)
	}
}

func TestADisabledKeyIsContainedAndOffersEnabling(t *testing.T) {
	in := standardIncident()
	in.Key.Status = "disabled"
	steps := admin.ResponseChecklist(in)
	if c := steps[2]; !c.Done || c.Why != admin.WhyDisabled || !c.Offered(admin.OfferEnable) {
		t.Errorf("contain = %+v", c)
	}
	if steps[1].State != "passed" || steps[3].State != "current" {
		t.Errorf("states = %v: the step after the last done one is current, the ones before it passed", states(steps))
	}
}

func TestARotationWithAGraceLeavesTheOldSecretWorkingUntilItEnds(t *testing.T) {
	in := standardIncident()
	until := responseNow.Add(time.Hour)
	after, _ := json.Marshal(map[string]any{"previous_valid_until": until})
	in.Incident.Actions = []admin.AuditEntry{{Action: "key.rotate", Actor: "admin", Time: responseNow, After: after}}
	steps := admin.ResponseChecklist(in)
	if c := steps[2]; c.Done || c.Why != admin.WhyGrace || c.Until == nil || !c.Until.Equal(until) || !c.Offered(admin.OfferDisable) {
		t.Errorf("contain in the grace = %+v", c)
	}
	if r := steps[3]; !r.Done || r.Why != admin.WhyRotated || r.By != "admin" {
		t.Errorf("replace = %+v", r)
	}
	in.Now = until.Add(time.Second)
	if c := admin.ResponseChecklist(in)[2]; !c.Done || c.Why != admin.WhyRotated {
		t.Errorf("contain after the grace = %+v", c)
	}
}

// A secret kman refuses already is not stopped, nor is it replaced, by what answers a leak.
func TestAnOldSecretIncidentClosesContainingAndReplacing(t *testing.T) {
	in := standardIncident()
	in.Incident.Rules = []string{admin.RuleRetiredSecret}
	steps := admin.ResponseChecklist(in)
	if !in.OldSecretOnly() || !steps[2].Closed || steps[2].Why != admin.WhyOldSecret || !steps[3].Closed {
		t.Errorf("steps = %+v", steps)
	}
	if steps[2].State != "skipped" {
		t.Errorf("states = %v", states(steps))
	}
}

func TestAResolvedIncidentStillAsksWhetherTheCredentialLeaked(t *testing.T) {
	in := standardIncident()
	ack, at := responseNow, responseNow
	in.Incident.State, in.Incident.Resolution, in.Incident.AcknowledgedAt, in.Incident.ResolvedAt = admin.IncidentResolved, "confirmed", &ack, &at
	steps := admin.ResponseChecklist(in)
	want := []string{"seen:done", "was-this-you:done", "contain:skipped", "replace:skipped", "leaked:current", "close:done"}
	if got := states(steps); !slices.Equal(got, want) {
		t.Fatalf("steps = %v, want %v", got, want)
	}
	in.Incident.Resolution = "false_positive"
	for _, s := range admin.ResponseChecklist(in)[2:5] {
		if s.State == "current" || s.Why != admin.WhyFalsePositive {
			t.Errorf("after a false positive %s = %+v: nothing is left to do", s.ID, s)
		}
	}
}

func TestACredentialReplacedSinceTheIncidentOpenedAnswersTheLeak(t *testing.T) {
	in := standardIncident()
	rotated := responseNow.Add(-time.Minute)
	in.Credential.RotatedAt = &rotated
	if l := admin.ResponseChecklist(in)[4]; !l.Done || l.Why != admin.WhyReplaced || l.At == nil {
		t.Errorf("leaked = %+v", l)
	}
	in.Credential = nil
	if l := admin.ResponseChecklist(in)[4]; !l.Closed || l.Why != admin.WhyNoCredential {
		t.Errorf("leaked with no credential = %+v", l)
	}
}
