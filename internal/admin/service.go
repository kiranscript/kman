package admin

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	"github.com/kiranscript/kman/internal/events"
	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/token"
	"github.com/kiranscript/kman/internal/vault"
)

// API is every command of the admin API. *Service implements it in process;
// the CLI's client implements it over /admin/v1. Each method reads its
// caller from ctx.
type API interface {
	CreateDashboardLoginLink(ctx context.Context, req CreateDashboardLoginLinkRequest) (DashboardLoginLink, error)

	Whoami(ctx context.Context) (Whoami, error)

	CreateAdminToken(ctx context.Context, req CreateAdminTokenRequest) (CreatedAdminToken, error)
	ListAdminTokens(ctx context.Context) (AdminTokenList, error)
	RotateAdminToken(ctx context.Context, req AdminTokenName) (CreatedAdminToken, error)
	RevokeAdminToken(ctx context.Context, req AdminTokenName) (AdminToken, error)

	Settings(ctx context.Context) (Settings, error)
	UpdateSettings(ctx context.Context, req SettingsUpdate) (Settings, error)

	Audit(ctx context.Context, req AuditQuery) (AuditPage, error)
	AuditNames(ctx context.Context) (AuditNames, error)

	ListPresets(ctx context.Context) (PresetList, error)
	AddUpstream(ctx context.Context, req AddUpstreamRequest) (Upstream, error)
	ListUpstreams(ctx context.Context) (UpstreamList, error)
	GetUpstream(ctx context.Context, req UpstreamRef) (Upstream, error)
	UpdateUpstream(ctx context.Context, req UpstreamUpdate) (Upstream, error)
	RemoveUpstream(ctx context.Context, req UpstreamRef) (Upstream, error)
	PlanUpstreamSync(ctx context.Context, req UpstreamRef) (UpstreamSyncPlan, error)
	SyncUpstream(ctx context.Context, req UpstreamSyncRequest) (Upstream, error)

	AddCredential(ctx context.Context, req AddCredentialRequest) (Credential, error)
	UpdateCredential(ctx context.Context, req CredentialUpdate) (Credential, error)
	RemoveCredential(ctx context.Context, req CredentialRef) (Credential, error)
	CompromiseCredential(ctx context.Context, req CompromiseCredentialRequest) (CompromisedCredential, error)

	CreateKey(ctx context.Context, req CreateKeyRequest) (CreatedKey, error)
	ListKeys(ctx context.Context, req KeyQuery) (KeyList, error)
	GetKey(ctx context.Context, req KeyRef) (Key, error)
	Places(ctx context.Context, req PlaceQuery) (KeyPlaces, error)
	UpdateKey(ctx context.Context, req KeyUpdate) (Key, error)
	DisableKey(ctx context.Context, req ContainKeyRequest) (Key, error)
	EnableKey(ctx context.Context, req KeyRef) (Key, error)
	RevokeKey(ctx context.Context, req ContainKeyRequest) (Key, error)
	RotateKey(ctx context.Context, req RotateKeyRequest) (RotatedKey, error)
	KeyClients(ctx context.Context, req KeyRef) (KeyClients, error)
	KeyCallers(ctx context.Context, req KeyRef) (KeyCallers, error)
	PreviewKeyPolicy(ctx context.Context, req PolicyPreviewRequest) (PolicyPreview, error)
	KeyRotations(ctx context.Context, req KeyRef) (KeyRotations, error)

	CreateCanary(ctx context.Context, req CreateCanaryRequest) (CreatedCanary, error)
	ListCanaries(ctx context.Context) (CanaryList, error)
	GetCanary(ctx context.Context, req CanaryRef) (Canary, error)
	UpdateCanary(ctx context.Context, req CanaryUpdate) (Canary, error)
	ResetCanary(ctx context.Context, req CanaryRef) (Canary, error)

	ListIncidents(ctx context.Context, req IncidentQuery) (IncidentList, error)
	GetIncident(ctx context.Context, req IncidentRef) (IncidentDetail, error)
	AckIncident(ctx context.Context, req IncidentRef) (Incident, error)
	ResolveIncident(ctx context.Context, req ResolveIncidentRequest) (Incident, error)
	ThisWasMe(ctx context.Context, req ThisWasMeRequest) (ThisWasMeResult, error)

	ListKnownSources(ctx context.Context, req KnownSourceQuery) (KnownSourceList, error)
	AddKnownSource(ctx context.Context, req AddKnownSourceRequest) (KnownSource, error)
	RemoveKnownSource(ctx context.Context, req KnownSourceRef) (KnownSource, error)

	ListPrices(ctx context.Context, req PriceQuery) (PriceList, error)
	PriceDataStatus(ctx context.Context) (PriceDataStatus, error)
	SetPriceOverride(ctx context.Context, req PriceOverrideSet) (PriceOverride, error)
	RemovePriceOverride(ctx context.Context, req PriceOverrideRef) (PriceOverride, error)
	ImportPriceOverrides(ctx context.Context, req PriceOverrideImport) (PriceOverrideImportResult, error)

	Exposure(ctx context.Context) (Exposure, error)
	Usage(ctx context.Context, req UsageQuery) (UsageSeries, error)

	Events(ctx context.Context, req EventQuery) (EventPage, error)
	StreamEvents(ctx context.Context, req EventStreamQuery) (EventStream, error)

	Backup(ctx context.Context) (Download, error)
	Prune(ctx context.Context, req PruneRequest) (PruneResult, error)

	UpdateStatus(ctx context.Context) (UpdateStatus, error)

	AddChannel(ctx context.Context, req AddChannelRequest) (CreatedChannel, error)
	ListChannels(ctx context.Context) (ChannelList, error)
	TestChannel(ctx context.Context, req ChannelRef) (ChannelTestResult, error)
	RemoveChannel(ctx context.Context, req ChannelRef) (Channel, error)
}

var _ API = (*Service)(nil)

// Options configures New.
type Options struct {
	Store *store.Store
	// ProxyURL returns the bound proxy origin as reached from the server host.
	ProxyURL func() string
	// GeoIP says which GeoIP databases kman has loaded. Nil says none.
	GeoIP func() GeoIP
	// DashboardOrigin returns the origin once serve has bound the dashboard, or empty if off.
	DashboardOrigin func() (origin, listenPort string)
	// Now is the clock: admin never reads the wall clock itself.
	Now func() time.Time
	// Rand is where new secrets come from. It defaults to crypto/rand; the
	// fixture generator passes a seeded one.
	Rand io.Reader
	// Vault seals credentials and holds their plaintext. Only init, which
	// makes no credential, runs without one.
	Vault *vault.Vault
	// Presets are the templates AddUpstream copies, from profiles, which
	// admin may not import (ADR 0006).
	Presets []registry.Preset
	// Apply publishes a committed change to the registry: pass
	// (*registry.Registry).Apply. Nil does nothing, for init, which serves
	// nothing, and tools that run no request path.
	Apply func(registry.Change)
	// Prices returns the price table this binary carries. The composition
	// root adapts it, since admin may not import pricing (SPEC §2).
	Prices func() PriceTable
	// NormalizePolicy is policy's rules for a key's policy: pass
	// policy.Normalize, which admin may not import (SPEC §2). It returns the
	// policy's version and the form to store. Key commands refuse to run
	// without it.
	NormalizePolicy func(raw []byte) (version int, normalized []byte, err error)
	// TryPolicy judges requests as the proxy would for a key on this upstream
	// under a policy as stored: what it answers is the refusal's error code, or
	// "". The composition root adapts the proxy, which admin may not import. Nil
	// previews nothing, for what runs no request path.
	TryPolicy func(upstreamID string, version int, policy string) func(method, path, model string) (code string)
	// ApplyPrices publishes every price override to the request path, whole,
	// after a command that changes one commits and at startup. The
	// composition root adapts it, since admin may not import pricing. Nil
	// does nothing, for what runs no request path.
	ApplyPrices func([]PriceOverride) error
	// Spend reports what a key has spent today and this month, beside its caps,
	// from its policy as stored. The composition root adapts the meter, which
	// admin may not import. Nil shows no spend, for what runs no request path.
	Spend func(keyID, policy string) KeySpend
	// Alerts is the alert service: every audit entry is handed to it in the
	// transaction that records it, and `channel test` sends through it. The
	// composition root passes the alerts module, which admin may not import.
	// Nil queues no alerts, for init and tools that run no alerts.
	Alerts Alerter
	// Update reports what the opt-in update check has learned. The composition
	// root passes it only when update_check is on; nil says the check is off.
	Update func() UpdateStatus
	// SettingDefaults supplies fallback defaults for settings absent from the
	// store (such as runtime settings read from kman.yaml on upgrade). Nil uses
	// DefaultSettings().
	SettingDefaults *Settings
	// OnSettingsChange is called after UpdateSettings commits a change.
	OnSettingsChange func(Settings)
	// Events is the bus the live event stream subscribes to. Nil, for init and
	// tools that run no request path, has no live events to stream.
	Events *events.Bus
	// StreamBuffer is how many events a live stream holds for a client that is
	// behind, before it starts losing them. Zero is the default, 256.
	StreamBuffer int
	// Argon2 overrides the Argon2id parameters used to hash operator passwords.
	// Zero fields use the production defaults (time=3, memory=64*1024 KiB, threads=1).
	Argon2 Argon2Params
	// Version, Commit, and BuiltAt identify this binary for SystemStatus.
	Version, Commit, BuiltAt string
	// Demo reports whether kman is running in demo mode.
	Demo bool
	// KeySource supplies the live master key for online restore validation and
	// online file-based rekeying.
	KeySource vault.KeySource
	// KeySourceType names the configured key source: "file", "env",
	// "systemd-creds", or "passphrase".
	KeySourceType string
	// MasterKeyFile is the key file path when KeySourceType is "file" or
	// "passphrase".
	MasterKeyFile string
	// VaultOptions configures vault operations during online restore and rekey.
	VaultOptions vault.Options
	// GeoIPStatus returns extended GeoIP status (paths, updated_at). Nil falls
	// back to GeoIP().
	GeoIPStatus func() GeoIPStatus
	// UpdateGeoIP downloads, validates, and hot-swaps GeoIP databases in the
	// composition root, keeping admin/geoip network-free (ADR 0008).
	UpdateGeoIP func(ctx context.Context, source string) (GeoIPStatus, error)
	// ReloadMeter reloads in-memory spend counters after an online DB restore.
	ReloadMeter func(ctx context.Context, now time.Time) error
}

// Service runs the admin commands.
type Service struct {
	store     *store.Store
	now       func() time.Time
	rand      io.Reader
	vault     *vault.Vault
	presets   []registry.Preset
	apply     func(registry.Change)
	prices    func() PriceTable
	policy    func(raw []byte) (int, []byte, error)
	publish   func([]PriceOverride) error
	spend     func(keyID, policy string) KeySpend
	tryPolicy func(upstreamID string, version int, policy string) func(method, path, model string) string
	alerts           Alerter
	update           func() UpdateStatus
	settingDefaults  Settings
	onSettingsChange func(Settings)

	// The proxy address is available once serve has bound its listeners.
	proxyURL        func() string
	dashboardOrigin func() (origin, listenPort string)
	geoip           func() GeoIP
	geoipStatus     func() GeoIPStatus
	updateGeoIP     func(ctx context.Context, source string) (GeoIPStatus, error)
	reloadMeter     func(ctx context.Context, now time.Time) error
	version         string
	commit          string
	builtAt         string
	demo            bool
	keySource       vault.KeySource
	keySourceType   string
	masterKeyFile   string
	vaultOpts       vault.Options
	geoipMu         sync.Mutex
	unpriced        unpricedCache
	dashboard       dashboardCredentials
	argon2          Argon2Params
	loginLimiter    *loginBackoff
	browserHub      *browserSessionHub

	// bus is where live event streams subscribe, and streams are the ones open.
	bus          *events.Bus
	streamBuffer int
	streams      *streams
	// watched are the streams of WatchEvents.
	watched *streams

	// publishing holds a command from its transaction to its publish, so
	// memory sees commands in the order they committed. The request path
	// never takes it.
	publishing sync.Mutex

	// settle wakes RunSettling after a rotation.
	settle chan struct{}
}

// New returns the admin service over opts.Store.
func New(opts Options) *Service {
	s := &Service{proxyURL: opts.ProxyURL, store: opts.Store, now: opts.Now, rand: opts.Rand, vault: opts.Vault, presets: opts.Presets, apply: opts.Apply, prices: opts.Prices, policy: opts.NormalizePolicy, publish: opts.ApplyPrices, spend: opts.Spend, tryPolicy: opts.TryPolicy, alerts: opts.Alerts, update: opts.Update, bus: opts.Events, streamBuffer: opts.StreamBuffer, streams: newStreams(maxEventStreams), watched: newStreams(maxWatchedStreams), argon2: opts.Argon2.withDefaults(), loginLimiter: newLoginBackoff(), browserHub: newBrowserSessionHub()}
	s.settle = make(chan struct{}, 1)
	s.settingDefaults = normalizeDefaults(opts.SettingDefaults)
	s.onSettingsChange = opts.OnSettingsChange
	s.dashboardOrigin = opts.DashboardOrigin
	s.geoip = opts.GeoIP
	s.geoipStatus = opts.GeoIPStatus
	s.updateGeoIP = opts.UpdateGeoIP
	s.reloadMeter = opts.ReloadMeter
	s.version = opts.Version
	s.commit = opts.Commit
	s.builtAt = opts.BuiltAt
	s.demo = opts.Demo
	s.keySource = opts.KeySource
	s.keySourceType = opts.KeySourceType
	s.masterKeyFile = opts.MasterKeyFile
	s.vaultOpts = opts.VaultOptions
	s.dashboard.links = make(map[token.Hash]dashboardCredential)
	s.dashboard.sessions = make(map[token.Hash]dashboardCredential)
	if s.rand == nil {
		s.rand = rand.Reader
	}
	if s.apply == nil {
		s.apply = func(registry.Change) {}
	}
	if s.publish == nil {
		s.publish = func([]PriceOverride) error { return nil }
	}
	return s
}

// audit is one audit entry a command records. Before and After are
// marshalled to JSON and must never hold a secret.
type audit struct {
	action        string
	kind, id      string
	before, after any
	// incident is the incident this change was made for, 0 for none: it goes
	// on the audit entry, so the incident's timeline shows it.
	incident int64
}

// effects is what a command does to memory once it has committed. A command
// that has any fills one in during its transaction and passes it to
// commandWith, since nothing in memory may change before the commit.
type effects struct {
	change registry.Change // the rows the request path reads
	seal   []sealedSecret  // cached in the vault before publishing
	wipe   []string        // wiped from the vault after publishing
	// overrides is every price override after the command, when it changed
	// any. Nil means it changed none.
	overrides []PriceOverride
	// settings is the updated settings after UpdateSettings committed changes.
	settings *Settings
}

// sealedSecret is a sealed credential to cache.
type sealedSecret struct {
	id     string
	sealed vault.Sealed
}

// command runs one admin command, the one way anything changes: fn's
// writes and its audit entries, which carry the caller as their actor,
// commit in one store transaction; then the change is published to the
// registry. A command that fails, or records no entry, changes nothing and
// publishes nothing.
func (s *Service) command(ctx context.Context, fn func(tx *store.Tx, now time.Time) ([]audit, error)) error {
	return s.commandWith(ctx, &effects{}, fn)
}

// commandWith is command for a command with effects. A secret reaches the
// vault before the rows that name it are published, and leaves it only after
// they are gone, so the request path never finds a credential with no secret.
// fn must not run another command: commands publish one at a time.
func (s *Service) commandWith(ctx context.Context, fx *effects, fn func(tx *store.Tx, now time.Time) ([]audit, error)) error {
	c, err := caller(ctx)
	if err != nil {
		return err
	}
	s.publishing.Lock()
	defer s.publishing.Unlock()
	now := s.now()
	published := false
	err = s.store.Do(ctx, func(tx *store.Tx) error {
		entries, err := fn(tx, now)
		if err != nil || len(entries) == 0 {
			return err
		}
		for _, e := range entries {
			if err := s.appendAuditTx(tx, c, now, e); err != nil {
				return err
			}
		}
		published = true
		fx.change.Generation, err = tx.Generation()
		return err
	})
	if err != nil || !published {
		return err
	}
	// The command has committed. A vault that refuses now, which only a
	// closed vault does while kman shuts down, cannot undo it, so the rest
	// still runs and the caller hears about it.
	var putErr error
	for _, p := range fx.seal {
		putErr = errors.Join(putErr, s.vault.Put(p.id, p.sealed))
	}
	if fx.overrides != nil {
		putErr = errors.Join(putErr, s.publish(fx.overrides))
	}
	s.apply(fx.change)
	if fx.settings != nil && s.onSettingsChange != nil {
		s.onSettingsChange(fx.settings.clone())
	}
	for _, id := range fx.wipe {
		s.vault.Delete(id)
	}
	if s.alerts != nil {
		s.alerts.Wake() // after the secrets are cached, which the dispatcher needs
	}
	return putErr
}

func (s *Service) appendAuditTx(tx *store.Tx, c Caller, now time.Time, e audit) error {
	before, err := marshalOrEmpty(e.before)
	if err != nil {
		return err
	}
	after, err := marshalOrEmpty(e.after)
	if err != nil {
		return err
	}
	entry := store.AuditEntry{TS: now, Actor: c.Actor, Action: e.action,
		TargetKind: e.kind, TargetID: e.id, IncidentID: e.incident, BeforeJSON: before, AfterJSON: after, ClientIP: c.ClientIP}
	if entry.ID, err = tx.AppendAudit(entry); err != nil {
		return err
	}
	if s.alerts != nil {
		if err := s.alerts.AlertAudit(tx, entry); err != nil {
			return err
		}
	}
	return nil
}

// Load rebuilds what is held in memory from the store, at startup: each
// credential's plaintext in the vault, the price overrides, then the registry's
// snapshot, with every key, since the request path answers a revoked key by
// what it was. It takes
// no caller and changes nothing durable. A credential that does not decrypt
// fails it, naming the credential: kman will not serve with one it cannot use.
func (s *Service) Load(ctx context.Context) error {
	s.publishing.Lock()
	defer s.publishing.Unlock()
	_, _, err := s.loadLocked(ctx, s.vault, false)
	return err
}

func (s *Service) loadLocked(ctx context.Context, targetVault *vault.Vault, replaceVault bool) (Settings, bool, error) {
	change := registry.Change{Reset: replaceVault}
	var sealed []sealedSecret
	var overrides []PriceOverride
	var settings Settings
	var hasOperator bool
	err := s.store.Do(ctx, func(tx *store.Tx) error {
		meta, err := tx.Meta()
		if err != nil {
			return err
		}
		change.Generation = meta.Generation
		upstreams, err := tx.Upstreams()
		if err != nil {
			return err
		}
		for _, u := range upstreams {
			p, err := publishedUpstream(u)
			if err != nil {
				return err
			}
			change.Upstreams = append(change.Upstreams, p)
		}
		creds, err := tx.Credentials()
		if err != nil {
			return err
		}
		for _, c := range creds {
			change.Credentials = append(change.Credentials, publishedCredential(c))
			sealed = append(sealed, sealedSecret{c.ID, sealedOf(c)})
		}
		channels, err := tx.AlertChannels()
		if err != nil {
			return err
		}
		for _, c := range channels {
			sealed = append(sealed, sealedSecret{c.ID, sealedOfChannel(c)})
		}
		keys, err := tx.Keys()
		if err != nil {
			return err
		}
		for _, k := range keys {
			published, err := publishedKey(tx, k)
			if err != nil {
				return err
			}
			change.Keys = append(change.Keys, published)
		}
		overrides, err = allOverrides(tx)
		if err != nil {
			return err
		}
		settings, err = s.loadSettings(tx)
		if err != nil {
			return err
		}
		hasOperator, err = tx.HasOperatorPassword()
		return err
	})
	if err != nil {
		return Settings{}, false, err
	}
	for _, p := range sealed {
		if err := targetVault.Put(p.id, p.sealed); err != nil {
			return Settings{}, false, fmt.Errorf("load secret %s: %w", p.id, err)
		}
	}
	if replaceVault {
		if err := s.vault.Replace(targetVault); err != nil {
			return Settings{}, false, err
		}
	}
	if err := s.publish(overrides); err != nil {
		return Settings{}, false, fmt.Errorf("load price overrides: %w", err)
	}
	s.apply(change)
	return settings, hasOperator, nil
}

// read runs fn in a transaction for a caller, changing nothing.
func (s *Service) read(ctx context.Context, fn func(tx *store.Tx) error) error {
	if _, err := caller(ctx); err != nil {
		return err
	}
	return s.store.Do(ctx, fn)
}

func marshalOrEmpty(v any) (string, error) {
	if v == nil {
		return "", nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return "", errors.Join(errors.New("admin: marshal audit entry"), err)
	}
	return string(b), nil
}
