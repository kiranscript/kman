package detect

import (
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/kiranscript/kman/internal/policy"
	"github.com/kiranscript/kman/internal/store"
)

// RuleRetiredSecret is raised by the use of a secret that a rotation replaced,
// while kman keeps its hash (#220). It is high, and critical when the rotation
// answered an incident: the secret was known to have leaked, and someone still
// has it. A key's policy may turn it off. Known sources do not: it says who holds
// an old secret, not where a key may be used from.
const RuleRetiredSecret = "retired_secret"

// MaxRetiredPerKeyPerBatch bounds the detections one batch of events records for
// one key's rotated-out secrets, one for each source that used one, so that a
// thief hammering cannot make the writer's transaction slow. The other uses are
// added to the incident's counter.
const MaxRetiredPerKeyPerBatch = 10

// observeRetired raises retired_secret for the batch's uses of rotated-out
// secrets, with one alert for each key.
func (e *Engine) observeRetired(tx *store.Tx, rows []store.EventRow) error {
	var keys []string
	byKey := map[string][]store.EventRow{}
	for _, r := range rows {
		if r.KeyID == "" || r.SecretRotatedAt.IsZero() {
			continue
		}
		if _, ok := byKey[r.KeyID]; !ok {
			keys = append(keys, r.KeyID)
		}
		byKey[r.KeyID] = append(byKey[r.KeyID], r)
	}
	for _, id := range keys {
		if err := e.raiseRetired(tx, id, byKey[id]); err != nil {
			return err
		}
	}
	return nil
}

func (e *Engine) raiseRetired(tx *store.Tx, id string, uses []store.EventRow) error {
	key, err := tx.Key(id)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return nil
	case err != nil:
		return err
	}
	pol, err := policy.Parse(key.PolicyJSON)
	if err != nil {
		e.o.Log.Error("detect: a key's policy cannot be read; its rules use the defaults", "key", id, "err", err)
		pol = policy.Policy{}
	}
	if !pol.RuleEnabled(RuleRetiredSecret) {
		return nil
	}
	answered, err := answeredRotations(tx, id)
	if err != nil {
		return err
	}
	incidentOf := func(r store.EventRow) int64 { return answered[r.SecretRotatedAt.UnixMilli()] }
	// The critical ones first, so that the bound never leaves one out, and the
	// earliest of each.
	slices.SortStableFunc(uses, func(a, b store.EventRow) int {
		if ac, bc := incidentOf(a) != 0, incidentOf(b) != 0; ac != bc {
			if ac {
				return -1
			}
			return 1
		}
		return a.Time.Compare(b.Time)
	})
	type source struct {
		address, client string
		rotated         int64
	}
	seen := map[source]bool{}
	var ds []Detection
	var counted int64
	var last time.Time // the latest of those only counted
	for _, r := range uses {
		from := source{r.ClientIP, r.Client, r.SecretRotatedAt.UnixMilli()}
		if seen[from] || len(ds) >= MaxRetiredPerKeyPerBatch {
			counted++
			if r.Time.After(last) {
				last = r.Time
			}
			continue
		}
		seen[from] = true
		ds = append(ds, retiredDetection(r, incidentOf(r)))
	}
	outs, err := e.RaiseGroup(tx, ds)
	if err != nil {
		return err
	}
	for _, out := range outs {
		if out.Change != Repeated && e.o.Alerts != nil {
			e.wakePending.Store(true)
		}
	}
	if counted == 0 {
		return nil
	}
	inc, err := tx.UnresolvedIncident(id)
	if err != nil {
		return err
	}
	inc.Detections += counted
	if last.After(inc.LastFiredAt) {
		inc.LastFiredAt = last
	}
	_, err = tx.UpdateIncident(inc)
	return err
}

// answeredRotations are the key's rotations that were made for an incident, by
// when they were made, to the millisecond. A rotation pruned from the audit log
// is not among them.
func answeredRotations(tx *store.Tx, id string) (map[int64]int64, error) {
	entries, err := tx.AuditEntriesOf("key", id, "key.rotate")
	if err != nil {
		return nil, err
	}
	out := map[int64]int64{}
	for _, a := range entries {
		if a.IncidentID != 0 {
			out[a.TS.UnixMilli()] = a.IncidentID
		}
	}
	return out, nil
}

// retiredDetection is the detection for one use of a rotated-out secret;
// incident is the one the rotation answered, or zero.
func retiredDetection(r store.EventRow, incident int64) Detection {
	d := Detection{KeyID: r.KeyID, Rule: RuleRetiredSecret, Severity: store.SeverityHigh, At: r.Time, Evidence: store.Evidence{
		Address: cleanText(r.ClientIP), Network: store.NetworkOf(r.ClientIP), Country: cleanText(r.Country),
		ASN: r.ASN, ASOrg: cleanText(r.ASOrg), Client: cleanText(r.Client),
		Observed: "a secret rotated out on " + r.SecretRotatedAt.UTC().Format(time.DateOnly),
		Detail:   "the request was refused",
	}}
	if code := cleanText(r.BlockedCode); code != "" {
		d.Evidence.Detail += " (" + code + ")"
	}
	if incident != 0 {
		d.Severity = store.SeverityCritical
		d.Evidence.Observed += ", by the rotation that answered incident " + strconv.FormatInt(incident, 10)
	}
	return d
}
