package cli

import (
	"context"
	"fmt"
	"io"
	"strconv"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

// canaryKind is the kind the admin API gives a canary.
const canaryKind = "canary"

// printIncidentNext prints what is left to do about an incident, as the
// dashboard's checklist shows it (admin.ResponseChecklist): the steps not done,
// numbered, each with the command that takes it.
func printIncidentNext(ctx context.Context, w io.Writer, cl *client, d admin.IncidentDetail, now time.Time) error {
	in, planted, err := responseInput(ctx, cl, d, now)
	if err != nil {
		return fmt.Errorf("the next steps could not be worked out: %w", err)
	}
	id := strconv.FormatInt(d.ID, 10)
	var lines []string
	for _, st := range admin.ResponseChecklist(in) {
		if st.Done || st.Closed || st.State == admin.StateSkipped {
			continue
		}
		if text := stepText(st, in, planted, id); text != "" {
			lines = append(lines, text)
		}
	}
	if len(lines) == 0 {
		return nil
	}
	fmt.Fprintln(w, "\nNext:")
	for i, l := range lines {
		fmt.Fprintf(w, "  %d. %s\n", i+1, l)
	}
	who, err := cl.Whoami(ctx)
	if err == nil && who.DashboardServed {
		fmt.Fprintf(w, "  Or open it: kman dashboard --next /ui/incidents/%s\n", id)
	}
	return nil
}

// responseInput reads what the checklist is worked out from.
// planted is where a canary was planted.
func responseInput(ctx context.Context, cl *client, d admin.IncidentDetail, now time.Time) (in admin.ResponseInput, planted string, err error) {
	if now.IsZero() {
		now = d.LastFiredAt // a client with no clock asks no later than the incident's last firing
	}
	in = admin.ResponseInput{Incident: d, Now: now}
	key, err := cl.GetKey(ctx, admin.KeyRef{ID: d.KeyID})
	if err != nil {
		return in, "", err
	}
	in.Key = key
	if key.Kind == canaryKind {
		c, err := cl.GetCanary(ctx, admin.CanaryRef{ID: d.KeyID})
		if err != nil {
			return in, "", err
		}
		in.Canary = true
		return in, c.Planted, nil
	}
	upstreams, err := cl.ListUpstreams(ctx)
	if err != nil {
		return in, "", err
	}
	for _, u := range upstreams.Upstreams {
		for _, c := range u.Credentials {
			if c.ID == key.CredentialID {
				in.Credential = &c
			}
		}
	}
	return in, "", nil
}

// stepText is what to say of a step still to take: its command, led by when to
// take it where that is not plain.
func stepText(st admin.ResponseStep, in admin.ResponseInput, planted, id string) string {
	key, forIncident := in.Key.ID, " --incident "+id
	switch st.ID {
	case admin.StepSeen:
		return "kman incident ack " + id
	case admin.StepWasMe:
		return "If this was you: kman incident this-was-me " + id
	case admin.StepContain:
		if !st.Offered(admin.OfferDisable) {
			return ""
		}
		return "To stop the key now: kman key disable " + key + forIncident
	case admin.StepReplace:
		return "To replace the secret: kman key rotate " + key + forIncident + "; to end the key: kman key revoke " + key + forIncident
	case admin.StepLeaked:
		return "If the real credential leaked: kman credential compromise " + in.Credential.Name + forIncident
	case admin.StepPlanted:
		return "Find who could read: " + cleanDashboard(planted) + ". Replace every other secret kept there."
	case admin.StepClose:
		return "kman incident resolve " + id + " --as confirmed"
	}
	return ""
}
