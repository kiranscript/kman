package admin

import (
	"time"

	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
)

// A key at risk (GLOSSARY) is one whose settings or state would make a leak more
// costly: open to any address, without a spend cap, close to its cap, or about
// to expire. It is defined here, once, for everything that shows it.

// The reasons a key is at risk.
const (
	RiskOpenToEveryAddress = ExposureOpenToEveryAddress
	RiskNoSpendCap         = "no_spend_cap"
	RiskNearSpendCap       = "near_spend_cap"
	RiskExpiringSoon       = "expiring_soon"
)

// The periods a spend cap covers.
const (
	PeriodDaily   = "daily"
	PeriodMonthly = "monthly"
)

const (
	// NearSpendCap is the fraction of a spend cap from which a key is close to it.
	NearSpendCap = 0.8
	// ExpiringSoon is how long before its expiry a key is about to expire.
	ExpiringSoon = 7 * 24 * time.Hour
)

// ExpiresSoon says a key that expires at expiresAt (zero for never) is about to
// expire at now, whether it has expired already or not.
func ExpiresSoon(expiresAt, now time.Time) bool {
	return !expiresAt.IsZero() && expiresAt.Sub(now) < ExpiringSoon
}

// KeyRisk is one reason a key is at risk.
type KeyRisk struct {
	Reason string
	// Period and Used say, for a key close to its cap, which cap and how much of
	// it is spent or held for requests in flight: 1 and above is a cap reached.
	Period string
	Used   float64
	// ExpiresAt is when a key about to expire does.
	ExpiresAt time.Time
}

// Metered says whether kman knows what a request to the upstream costs. A key
// with a spend cap on an upstream that is not metered is refused every request.
func (u Upstream) Metered() bool { return u.Profile != registry.ProfileGeneric }

// KeyRisks is why a leak of key would cost more than it should, now; metered is
// its upstream's. A key that cannot be used (disabled, revoked or expired) and
// a canary, which is meant to be left lying about, are not at risk. Without a
// meter to ask (key.Spend is nil) nothing is said about spend.
func KeyRisks(key Key, metered bool, now time.Time) ([]KeyRisk, error) {
	if key.Status != store.KeyActive || key.Kind == store.KeyCanary || (!key.ExpiresAt.IsZero() && !now.Before(key.ExpiresAt)) {
		return nil, nil
	}
	var risks []KeyRisk
	open, err := openToEveryAddress(string(key.Policy))
	if err != nil {
		return nil, err
	}
	if open {
		risks = append(risks, KeyRisk{Reason: RiskOpenToEveryAddress})
	}
	if metered && key.Spend != nil {
		if key.Spend.Today.CapMicro == 0 && key.Spend.Month.CapMicro == 0 {
			risks = append(risks, KeyRisk{Reason: RiskNoSpendCap})
		} else if period, used := tighterCap(*key.Spend); used >= NearSpendCap {
			risks = append(risks, KeyRisk{Reason: RiskNearSpendCap, Period: period, Used: used})
		}
	}
	if ExpiresSoon(key.ExpiresAt, now) {
		risks = append(risks, KeyRisk{Reason: RiskExpiringSoon, ExpiresAt: key.ExpiresAt})
	}
	return risks, nil
}

// tighterCap is the more used of a key's caps, and how much of it is used.
func tighterCap(s KeySpend) (period string, used float64) {
	for _, c := range []struct {
		period string
		spend  SpendPeriod
	}{{PeriodDaily, s.Today}, {PeriodMonthly, s.Month}} {
		if c.spend.CapMicro == 0 {
			continue
		}
		if u := float64(c.spend.CostMicro+c.spend.ReservedMicro) / float64(c.spend.CapMicro); period == "" || u > used {
			period, used = c.period, u
		}
	}
	return period, used
}
