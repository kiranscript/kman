package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"slices"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

// Retention policy names for the retention setting.
const (
	RetentionDefault        = "default"
	RetentionKeepEverything = "keep_everything"
)

// Settings are what an operator changes while kman runs (SPEC §3), as
// opposed to kman.yaml, which is read at startup.
type Settings struct {
	MaxKeyLifetimeSeconds   int64    `json:"max_key_lifetime_seconds" doc:"The longest any virtual key may stay valid. No key is created or extended past it. Default 365 days."`
	DefaultKeyTTLSeconds    int64    `json:"default_key_ttl_seconds" doc:"How long a new virtual key stays valid unless told otherwise. At most the maximum key lifetime. Default 90 days."`
	SpendTimezone           string   `json:"spend_timezone" doc:"The IANA time zone in which daily and monthly spend periods start at 00:00. Default UTC. A change takes effect when kman restarts."`
	ExposeClientAddresses   bool     `json:"expose_client_addresses" doc:"Whether the admin API may tell which client addresses used a key (GET /keys/{id}/clients), the networks a key was used from (GET /keys/{id}/places), and the client address of each event (GET /events and its stream). Off by default: an address is personal data, and it stays out of the API until an operator turns it on. Turning it on and off is audited."`
	LearningPeriodSeconds   int64    `json:"learning_period_seconds" doc:"How long, from its first forwarded request, a key's location rules (a new country, ASN, network or client) only record where it is used from, before they raise detections. A key's policy may set its own (learning_period). 0 is no learning period. Default 7 days, at most 90. A change applies at once, to keys that have already learned too: lowering it ends learning for the keys that have passed the shorter period, and raising it puts keys that had finished learning back into learning until the longer period, counted from each key's first forwarded request, has passed."`
	SoftBudgetPercents      []int    `json:"soft_budget_defaults" doc:"The percentages of each spend cap or soft budget that raise a warning when crossed, rising, for keys whose policy sets none (soft_budget_percents). Each warns once per day or month. Default 50, 80, 100; an empty list warns for no key that sets none. A change takes effect at the next check, within a minute."`
	Retention               string   `json:"retention" doc:"How long kman keeps events, hourly usage and delivered alerts: default (30 days of events and delivered alerts, 400 days of hourly usage) or keep_everything (never prune automatically). Changes apply without restarting."`
	UpdateCheck             bool     `json:"update_check" doc:"When true, kman asks the GitHub releases API once a day whether a newer release exists. Off by default. Changes apply without restarting."`
	TrustedProxies          []string `json:"trusted_proxies" doc:"Addresses or CIDR networks of reverse proxies in front of the proxy listener whose X-Forwarded-For kman trusts. Changes apply without restarting."`
	DashboardTrustedProxies []string `json:"dashboard_trusted_proxies" doc:"Addresses or CIDR networks of reverse proxies in front of the dashboard whose X-Forwarded-For kman trusts. Changes apply without restarting."`
}

// SettingsUpdate changes the settings it sets and leaves the rest. The
// result is checked as a whole, so a lifetime and a TTL can move together.
type SettingsUpdate struct {
	MaxKeyLifetimeSeconds   *int64    `json:"max_key_lifetime_seconds,omitempty"`
	DefaultKeyTTLSeconds    *int64    `json:"default_key_ttl_seconds,omitempty"`
	SpendTimezone           *string   `json:"spend_timezone,omitempty"`
	SoftBudgetPercents      *[]int    `json:"soft_budget_defaults,omitempty"`
	LearningPeriodSeconds   *int64    `json:"learning_period_seconds,omitempty"`
	ExposeClientAddresses   *bool     `json:"expose_client_addresses,omitempty"`
	Retention               *string   `json:"retention,omitempty"`
	UpdateCheck             *bool     `json:"update_check,omitempty"`
	TrustedProxies          *[]string `json:"trusted_proxies,omitempty"`
	DashboardTrustedProxies *[]string `json:"dashboard_trusted_proxies,omitempty"`
}

// The settings' keys, in the settings table and the audit log.
const (
	settingMaxKeyLifetime          = "max_key_lifetime"
	settingDefaultKeyTTL           = "default_key_ttl"
	settingSpendTimezone           = "spend_timezone"
	settingSoftBudgets             = "soft_budget_defaults"
	settingExposeClients           = "expose_client_addresses"
	settingLearningPeriod          = store.SettingLearningPeriod
	settingRetention               = "retention"
	settingUpdateCheck             = "update_check"
	settingTrustedProxies          = "trusted_proxies"
	settingDashboardTrustedProxies = "dashboard_trusted_proxies"
)

const day = 24 * 60 * 60

// DefaultSettings are an install's settings until an operator changes them.
func DefaultSettings() Settings {
	return Settings{
		MaxKeyLifetimeSeconds:   365 * day,
		DefaultKeyTTLSeconds:    90 * day,
		SpendTimezone:           "UTC",
		SoftBudgetPercents:      []int{50, 80, 100},
		LearningPeriodSeconds:   int64(store.DefaultLearningPeriod / time.Second),
		Retention:               RetentionDefault,
		UpdateCheck:             false,
		TrustedProxies:          []string{},
		DashboardTrustedProxies: []string{},
	}
}

// normalizeDefaults fills any unset fields of d from DefaultSettings.
func normalizeDefaults(d *Settings) Settings {
	def := DefaultSettings()
	if d == nil {
		return def
	}
	out := *d
	if out.MaxKeyLifetimeSeconds == 0 {
		out.MaxKeyLifetimeSeconds = def.MaxKeyLifetimeSeconds
	}
	if out.DefaultKeyTTLSeconds == 0 {
		out.DefaultKeyTTLSeconds = def.DefaultKeyTTLSeconds
	}
	if out.SpendTimezone == "" {
		out.SpendTimezone = def.SpendTimezone
	}
	if out.SoftBudgetPercents == nil {
		out.SoftBudgetPercents = slices.Clone(def.SoftBudgetPercents)
	} else {
		out.SoftBudgetPercents = slices.Clone(out.SoftBudgetPercents)
	}
	if d.MaxKeyLifetimeSeconds == 0 && d.DefaultKeyTTLSeconds == 0 && d.SpendTimezone == "" && d.LearningPeriodSeconds == 0 {
		out.LearningPeriodSeconds = def.LearningPeriodSeconds
	}
	if out.Retention == "" {
		out.Retention = def.Retention
	}
	out.TrustedProxies = nonNilStrings(out.TrustedProxies)
	out.DashboardTrustedProxies = nonNilStrings(out.DashboardTrustedProxies)
	return out
}

func (s Settings) clone() Settings {
	s.SoftBudgetPercents = slices.Clone(s.SoftBudgetPercents)
	s.TrustedProxies = nonNilStrings(s.TrustedProxies)
	s.DashboardTrustedProxies = nonNilStrings(s.DashboardTrustedProxies)
	return s
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return slices.Clone(s)
}

// ParseProxy parses an address or CIDR network for trusted_proxies or
// dashboard_trusted_proxies, unmapping IPv4-in-IPv6 addresses and masking
// prefixes.
func ParseProxy(setting, raw string) (netip.Prefix, error) {
	if p, err := netip.ParsePrefix(raw); err == nil {
		return p.Masked(), nil
	}
	a, err := netip.ParseAddr(raw)
	if err != nil || a.Zone() != "" {
		return netip.Prefix{}, fmt.Errorf("%s %q: use an address or a network such as 10.0.0.0/8", setting, raw)
	}
	a = a.Unmap()
	return netip.PrefixFrom(a, a.BitLen()), nil
}

// Limits on the settings. A key lifetime is finite: "never" is refused.
const (
	minLifetime    = 60 * 60    // an hour
	maxLifetime    = 3650 * day // ten years
	maxSoftBudgets = 10
	maxSoftPercent = 1000
)

// setting is one setting's key and value.
type setting struct {
	key   string
	value any
}

// list is s as its settings, in a fixed order.
func (s Settings) list() []setting {
	return []setting{
		{settingMaxKeyLifetime, s.MaxKeyLifetimeSeconds},
		{settingDefaultKeyTTL, s.DefaultKeyTTLSeconds},
		{settingSpendTimezone, s.SpendTimezone},
		{settingSoftBudgets, s.SoftBudgetPercents},
		{settingExposeClients, s.ExposeClientAddresses},
		{settingLearningPeriod, s.LearningPeriodSeconds},
		{settingRetention, s.Retention},
		{settingUpdateCheck, s.UpdateCheck},
		{settingTrustedProxies, nonNilStrings(s.TrustedProxies)},
		{settingDashboardTrustedProxies, nonNilStrings(s.DashboardTrustedProxies)},
	}
}

// load sets the setting key from its stored JSON. A key kman does not know
// is skipped, so a newer kman's settings do not break this one.
func (s *Settings) load(key string, raw []byte) error {
	var dst any
	switch key {
	case settingMaxKeyLifetime:
		dst = &s.MaxKeyLifetimeSeconds
	case settingDefaultKeyTTL:
		dst = &s.DefaultKeyTTLSeconds
	case settingSpendTimezone:
		dst = &s.SpendTimezone
	case settingSoftBudgets:
		dst = &s.SoftBudgetPercents
	case settingExposeClients:
		dst = &s.ExposeClientAddresses
	case settingLearningPeriod:
		dst = &s.LearningPeriodSeconds
	case settingRetention:
		dst = &s.Retention
	case settingUpdateCheck:
		dst = &s.UpdateCheck
	case settingTrustedProxies:
		dst = &s.TrustedProxies
	case settingDashboardTrustedProxies:
		dst = &s.DashboardTrustedProxies
	default:
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return err
	}
	s.TrustedProxies = nonNilStrings(s.TrustedProxies)
	s.DashboardTrustedProxies = nonNilStrings(s.DashboardTrustedProxies)
	return nil
}

// apply returns s with u applied, and whether u names any setting.
func (s Settings) apply(u SettingsUpdate) (Settings, bool) {
	named := false
	if u.MaxKeyLifetimeSeconds != nil {
		s.MaxKeyLifetimeSeconds, named = *u.MaxKeyLifetimeSeconds, true
	}
	if u.DefaultKeyTTLSeconds != nil {
		s.DefaultKeyTTLSeconds, named = *u.DefaultKeyTTLSeconds, true
	}
	if u.SpendTimezone != nil {
		s.SpendTimezone, named = *u.SpendTimezone, true
	}
	if u.SoftBudgetPercents != nil {
		s.SoftBudgetPercents, named = slices.Clone(*u.SoftBudgetPercents), true
	}
	if u.ExposeClientAddresses != nil {
		s.ExposeClientAddresses, named = *u.ExposeClientAddresses, true
	}
	if u.LearningPeriodSeconds != nil {
		s.LearningPeriodSeconds, named = *u.LearningPeriodSeconds, true
	}
	if u.Retention != nil {
		s.Retention, named = *u.Retention, true
	}
	if u.UpdateCheck != nil {
		s.UpdateCheck, named = *u.UpdateCheck, true
	}
	if u.TrustedProxies != nil {
		s.TrustedProxies, named = nonNilStrings(*u.TrustedProxies), true
	}
	if u.DashboardTrustedProxies != nil {
		s.DashboardTrustedProxies, named = nonNilStrings(*u.DashboardTrustedProxies), true
	}
	return s, named
}

// Settings returns the install's settings, defaults filled in.
func (s *Service) Settings(ctx context.Context) (Settings, error) {
	var out Settings
	err := s.read(ctx, func(tx *store.Tx) error {
		var err error
		out, err = s.loadSettings(tx)
		return err
	})
	return out, err
}

// UpdateSettings applies u, auditing each setting it changes. Setting a
// value to what it already is records nothing.
func (s *Service) UpdateSettings(ctx context.Context, u SettingsUpdate) (Settings, error) {
	var out Settings
	fx := &effects{}
	err := s.commandWith(ctx, fx, func(tx *store.Tx, now time.Time) ([]audit, error) {
		cur, err := s.loadSettings(tx)
		if err != nil {
			return nil, err
		}
		next, named := cur.apply(u)
		if !named {
			return nil, errorf(CodeInvalid, "the update names no setting")
		}
		if err := next.check(); err != nil {
			return nil, err
		}
		var entries []audit
		before := cur.list()
		for i, after := range next.list() {
			raw, err := json.Marshal(after.value)
			if err != nil {
				return nil, err
			}
			if old, _ := json.Marshal(before[i].value); string(old) == string(raw) {
				continue
			}
			if _, err := tx.PutSetting(store.Setting{Key: after.key, ValueJSON: string(raw), UpdatedAt: now}); err != nil {
				return nil, err
			}
			entries = append(entries, audit{action: "settings.set", kind: "setting", id: after.key,
				before: before[i].value, after: after.value})
		}
		out = next
		if len(entries) > 0 {
			copied := next.clone()
			fx.settings = &copied
		}
		return entries, nil
	})
	return out, err
}

// loadSettings reads the settings table over the service's defaults.
func (s *Service) loadSettings(tx *store.Tx) (Settings, error) {
	out := s.settingDefaults.clone()
	rows, err := tx.Settings()
	if err != nil {
		return Settings{}, err
	}
	for _, r := range rows {
		if err := out.load(r.Key, []byte(r.ValueJSON)); err != nil {
			return Settings{}, fmt.Errorf("admin: setting %s holds %s: %w", r.Key, r.ValueJSON, err)
		}
	}
	return out, nil
}

// check enforces the rules on settings as a whole.
func (s Settings) check() error {
	for _, d := range []struct {
		name string
		v    int64
	}{{settingMaxKeyLifetime, s.MaxKeyLifetimeSeconds}, {settingDefaultKeyTTL, s.DefaultKeyTTLSeconds}} {
		if d.v < minLifetime || d.v > maxLifetime {
			return errorf(CodeInvalid, "%s must be between 1 hour and 3650 days", d.name)
		}
	}
	if s.DefaultKeyTTLSeconds > s.MaxKeyLifetimeSeconds {
		return errorf(CodeInvalid, "default_key_ttl must not exceed max_key_lifetime")
	}
	if s.SpendTimezone == "" || s.SpendTimezone == "Local" {
		return errorf(CodeInvalid, "spend_timezone must name an IANA time zone, such as UTC or Europe/Berlin")
	}
	if _, err := time.LoadLocation(s.SpendTimezone); err != nil {
		return errorf(CodeInvalid, "spend_timezone %q is not a time zone kman knows", s.SpendTimezone)
	}
	if s.LearningPeriodSeconds < 0 || s.LearningPeriodSeconds > 90*day {
		return errorf(CodeInvalid, "learning_period must be between 0 (none) and 90 days")
	}
	if len(s.SoftBudgetPercents) > maxSoftBudgets {
		return errorf(CodeInvalid, "soft_budget_defaults holds at most %d percentages", maxSoftBudgets)
	}
	prev := 0
	for _, p := range s.SoftBudgetPercents {
		if p <= prev || p > maxSoftPercent {
			return errorf(CodeInvalid, "soft_budget_defaults must be rising percentages from 1 to %d", maxSoftPercent)
		}
		prev = p
	}
	switch s.Retention {
	case RetentionDefault, RetentionKeepEverything:
	default:
		return errorf(CodeInvalid, "retention %q must be %s or %s", s.Retention, RetentionDefault, RetentionKeepEverything)
	}
	for _, p := range s.TrustedProxies {
		if _, err := ParseProxy(settingTrustedProxies, p); err != nil {
			return errorf(CodeInvalid, "%s", err.Error())
		}
	}
	for _, p := range s.DashboardTrustedProxies {
		if _, err := ParseProxy(settingDashboardTrustedProxies, p); err != nil {
			return errorf(CodeInvalid, "%s", err.Error())
		}
	}
	return nil
}
