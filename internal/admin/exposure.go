package admin

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// The rules Exposure checks. A key can break more than one, and each is its own
// finding.
const (
	ExposureOpenToEveryAddress = "open_to_every_address"
	ExposureNeverExpires       = "never_expires"
	ExposureUnused             = "unused"
)

// unusedAfter is how long a key may sit idle before Exposure reports it. A key
// that is not used is a key nobody would miss, and nobody would notice being
// used.
const unusedAfter = 30 * 24 * time.Hour

// maxNamedNetworks is the most networks an open key's fix names. A key used from
// more roams, and a list that long is not one an operator can check.
const maxNamedNetworks = 16

// Exposure is the keys that would be easy to abuse, each with its recommended
// remediation. It is empty when there is nothing to fix.
type Exposure struct {
	Findings    []ExposureFinding `json:"findings"`
	KeysChecked int               `json:"keys_checked" doc:"How many keys were looked at: the keys that work now. A disabled, revoked or expired key cannot be abused, and a canary is meant to be left alone."`
}

// ExposureFinding is one rule one key breaks.
type ExposureFinding struct {
	KeyID      string     `json:"key_id"`
	Name       string     `json:"name,omitempty"`
	Rule       string     `json:"rule" doc:"open_to_every_address, never_expires or unused."`
	Message    string     `json:"message"`
	LastUsedAt *time.Time `json:"last_used_at,omitempty" doc:"For unused: the start of the last hour in which the key forwarded a request. Absent if it never has."`
	Fix        string     `json:"fix" doc:"Recommended remediation in the dashboard or via the Admin API. An open key's names the networks the key was used from when expose_client_addresses is on, and otherwise uses a placeholder."`
}

// Exposure finds the keys that work now and would be easy to abuse if they
// leaked: open to every address (no allowed_cidrs and no allowed_countries,
// SPEC §6), never expiring, or not used for 30 days. It reads and changes
// nothing, and works from usage_hourly, so "used" is as fine as an hour. A
// request kman refused is not a use. A key with no usage record is called unused
// only once usage_hourly reaches back 30 days or more, since traffic from before
// usage was recorded left no record to find.
func (s *Service) Exposure(ctx context.Context) (Exposure, error) {
	out := Exposure{Findings: []ExposureFinding{}}
	now := s.now()
	err := s.read(ctx, func(tx *store.Tx) error {
		rows, err := tx.Keys()
		if err != nil {
			return err
		}
		used, err := tx.LastUsed()
		if err != nil {
			return err
		}
		recordedSince, err := tx.FirstUsageHour()
		if err != nil {
			return err
		}
		// Traffic from before usage was recorded left no row, so a key with none
		// is idle only if usage has been recorded for the whole window.
		recordedWindow := !recordedSince.IsZero() && now.Sub(recordedSince) >= unusedAfter
		settings, err := s.loadSettings(tx)
		if err != nil {
			return err
		}
		for _, k := range rows {
			if k.Status != store.KeyActive || k.Kind == store.KeyCanary || (!k.ExpiresAt.IsZero() && !now.Before(k.ExpiresAt)) {
				continue
			}
			out.KeysChecked++
			ref := cmp.Or(k.Name, k.ID)
			found := func(rule, message, fix string) ExposureFinding {
				return ExposureFinding{KeyID: k.ID, Name: k.Name, Rule: rule, Message: message, Fix: fix}
			}
			open, err := openToEveryAddress(k.PolicyJSON)
			if err != nil {
				return fmt.Errorf("admin: key %s: policy: %w", k.ID, err)
			}
			if open {
				var networks []string
				if settings.ExposeClientAddresses {
					if networks, err = usedFrom(tx, k.ID); err != nil {
						return err
					}
				}
				advice := "Replace <network/bits> with the network it is used from."
				if len(networks) > 0 {
					advice = "The fix locks it to the networks kman has forwarded its requests from: check that each is yours before you run it, since a thief's would be among them."
				}
				fix, err := lockFix(ref, k.PolicyJSON, networks)
				if err != nil {
					return fmt.Errorf("admin: key %s: policy: %w", k.ID, err)
				}
				out.Findings = append(out.Findings, found(ExposureOpenToEveryAddress,
					"Its policy has no allowed_cidrs and no allowed_countries, so anyone who holds it can use it from anywhere. "+advice, fix))
			}
			if k.ExpiresAt.IsZero() {
				message, fix := neverExpiresFix(ref, k, settings, now)
				out.Findings = append(out.Findings, found(ExposureNeverExpires, message, fix))
			}
			idleSince, last := k.CreatedAt, used[k.ID]
			if !last.IsZero() {
				idleSince = last
			}
			if idle := now.Sub(idleSince); idle >= unusedAfter && (!last.IsZero() || recordedWindow) {
				f := found(ExposureUnused, "", "Disable key "+ref+" in the dashboard or via POST /admin/v1/keys/"+ref+"/disable")
				days := int(idle / (24 * time.Hour))
				if last.IsZero() {
					f.Message = fmt.Sprintf("It has never been used, and it was created %d days ago.", days)
				} else {
					f.LastUsedAt = &last
					f.Message = fmt.Sprintf("It was last used %s, %d days ago.", last.UTC().Format(time.DateOnly), days)
				}
				f.Message += " Disable it, and enable it again if something needs it."
				out.Findings = append(out.Findings, f)
			}
		}
		return nil
	})
	if err != nil {
		return Exposure{}, err
	}
	return out, nil
}

// openToEveryAddress reports whether a stored policy has neither an address
// lock nor a country lock.
func openToEveryAddress(policy string) (bool, error) {
	var p struct {
		CIDRs     []string `json:"allowed_cidrs"`
		Countries []string `json:"allowed_countries"`
	}
	if err := json.Unmarshal([]byte(policy), &p); err != nil {
		return false, err
	}
	return len(p.CIDRs) == 0 && len(p.Countries) == 0, nil
}

// usedFrom is the networks kman has forwarded the key's requests from, sorted. A
// network it only refused is not one the key is used from, and may be a
// thief's. There are none when there are too many to name: a lock naming only
// some would cut off the rest.
func usedFrom(tx *store.Tx, keyID string) ([]string, error) {
	rows, err := tx.Places(keyID, store.PlaceNetwork)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, p := range rows {
		if p.Count > 0 && p.Value != store.PlaceOther {
			out = append(out, p.Value)
		}
	}
	if len(out) > maxNamedNetworks {
		return nil, nil
	}
	slices.Sort(out)
	return out, nil
}

// lockFix describes the remediation that locks a key to networks, or to a
// placeholder when none is named: its policy with allowed_cidrs added, since
// PATCH /admin/v1/keys/{id} replaces the whole policy.
func lockFix(ref, policy string, networks []string) (string, error) {
	p := map[string]json.RawMessage{}
	if err := json.Unmarshal([]byte(policy), &p); err != nil {
		return "", err
	}
	if len(networks) == 0 {
		networks = []string{"<network/bits>"}
	}
	cidrs, err := unescapedJSON(networks)
	if err != nil {
		return "", err
	}
	p["allowed_cidrs"] = cidrs
	raw, err := unescapedJSON(p)
	if err != nil {
		return "", err
	}
	return "Update key " + ref + " policy in the dashboard or via PATCH /admin/v1/keys/" + ref + " with policy " + string(raw), nil
}

// unescapedJSON is v as JSON for a person to read: <, > and & are left as they
// are, where json.Marshal escapes them for HTML.
func unescapedJSON(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// neverExpiresFix is what to tell the operator of a key with no expiry. The
// key can be given the default TTL, or what is left of the maximum key
// lifetime if that is less, and when none is left it can only be replaced.
func neverExpiresFix(ref string, k store.VirtualKey, s Settings, now time.Time) (message, fix string) {
	ttl := min(seconds(s.DefaultKeyTTLSeconds), k.CreatedAt.Add(seconds(s.MaxKeyLifetimeSeconds)).Sub(now))
	if ttl < time.Hour {
		return "It never expires, and it is older than the maximum key lifetime, so it cannot be given an expiry. Revoke it and create a replacement in the dashboard or via /admin/v1/keys.",
			"Revoke key " + ref + " in the dashboard or via POST /admin/v1/keys/" + ref + "/revoke and create a replacement"
	}
	hours := int64(ttl / time.Hour)
	text := fmt.Sprintf("%dh", hours)
	if hours%24 == 0 {
		text = fmt.Sprintf("%dd", hours/24)
	}
	return "It never expires. Give it an expiry.", "Set an expiry (" + text + ") for key " + ref + " in the dashboard or via PATCH /admin/v1/keys/" + ref
}
