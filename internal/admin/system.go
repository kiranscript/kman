package admin

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"

	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/vault"
)

// GeoIPStatus describes loaded GeoIP databases and their paths/age for system status.
type GeoIPStatus struct {
	Country     bool       `json:"country"`
	ASN         bool       `json:"asn"`
	CountryPath string     `json:"country_path,omitempty"`
	ASNPath     string     `json:"asn_path,omitempty"`
	UpdatedAt   *time.Time `json:"updated_at,omitempty"`
	AgeDays     int        `json:"age_days"`
}

// GeoIPUpdateRequest overrides the DB-IP Lite mirror URL when provided.
type GeoIPUpdateRequest struct {
	Source string `json:"source,omitempty"`
}

// UnpricedModelKey names a virtual key that asked for an unpriced model.
type UnpricedModelKey struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// UnpricedModel describes a recently refused unpriced model.
type UnpricedModel struct {
	Model    string             `json:"model"`
	Upstream string             `json:"upstream"`
	Preset   string             `json:"preset,omitempty"`
	Refused  int                `json:"refused"`
	Keys     []UnpricedModelKey `json:"keys"`
	LastSeen time.Time          `json:"last_seen"`
}

// SystemStatus summarizes runtime state for the dashboard system and maintenance views.
type SystemStatus struct {
	Version        string          `json:"version"`
	Commit         string          `json:"commit"`
	BuiltAt        string          `json:"built_at"`
	ProxyURL       string          `json:"proxy_url"`
	DashboardURL   string          `json:"dashboard_url"`
	KeySource      string          `json:"key_source"`
	CanRekeyOnline bool            `json:"can_rekey_online"`
	RekeyGuidance  string          `json:"rekey_guidance"`
	Demo           bool            `json:"demo"`
	GeoIP          GeoIPStatus     `json:"geoip"`
	Update         UpdateStatus    `json:"update"`
	UnpricedModels []UnpricedModel `json:"unpriced_models"`
}

// RestoreResult reports the outcome of an online database restore.
type RestoreResult struct {
	OK              bool   `json:"ok"`
	SchemaVersion   int    `json:"schema_version"`
	InstallID       string `json:"install_id"`
	DataKeyID       string `json:"data_key_id"`
	RevokedSessions int    `json:"revoked_sessions"`
	NeedsSetup      bool   `json:"needs_setup"`
	SetupToken      string `json:"setup_token,omitempty"`
}

// RekeyResult reports the outcome of an online file-based master-key rekey.
type RekeyResult struct {
	OK             bool   `json:"ok"`
	DataKeyID      string `json:"data_key_id"`
	KEKFingerprint string `json:"kek_fingerprint"`
	Secrets        int    `json:"secrets"`
}

type restoreAudit struct {
	SchemaVersion   int    `json:"schema_version"`
	InstallID       string `json:"install_id"`
	DataKeyID       string `json:"data_key_id"`
	RevokedSessions int    `json:"revoked_sessions"`
}

type rekeyAudit struct {
	DataKey        string `json:"data_key"`
	KEKFingerprint string `json:"kek_fingerprint"`
	KeySource      string `json:"key_source"`
	Secrets        int    `json:"secrets,omitempty"`
}

// SystemStatus returns runtime status, GeoIP status, update status, key-source
// guidance, and any unpriced models from recent refusals.
func (s *Service) SystemStatus(ctx context.Context) (SystemStatus, error) {
	if _, err := caller(ctx); err != nil {
		return SystemStatus{}, err
	}
	var proxyURL, dashURL string
	if s.proxyURL != nil {
		proxyURL = s.proxyURL()
	}
	if s.dashboardOrigin != nil {
		dashURL, _ = s.dashboardOrigin()
	}
	var upd UpdateStatus
	if s.update != nil {
		upd = s.update()
	}
	unpriced, err := s.unpricedModels(ctx)
	if err != nil {
		return SystemStatus{}, err
	}
	canRekey := s.keySourceType == "file" && s.masterKeyFile != ""
	guidance := ""
	if !canRekey {
		guidance = rekeyGuidance(s.keySourceType)
	}
	return SystemStatus{
		Version:        s.version,
		Commit:         s.commit,
		BuiltAt:        s.builtAt,
		ProxyURL:       proxyURL,
		DashboardURL:   dashURL,
		KeySource:      s.keySourceType,
		CanRekeyOnline: canRekey,
		RekeyGuidance:  guidance,
		Demo:           s.demo,
		GeoIP:          s.currentGeoIPStatus(),
		Update:         upd,
		UnpricedModels: unpriced,
	}, nil
}

func (s *Service) currentGeoIPStatus() GeoIPStatus {
	var st GeoIPStatus
	if s.geoipStatus != nil {
		st = s.geoipStatus()
	} else {
		g := s.geoIP()
		st = GeoIPStatus{Country: g.Country, ASN: g.ASN}
	}
	if st.UpdatedAt != nil {
		now := s.nowUTC()
		if now.After(*st.UpdatedAt) {
			st.AgeDays = int(now.Sub(*st.UpdatedAt) / (24 * time.Hour))
		}
	}
	return st
}

func rekeyGuidance(keySource string) string {
	switch keySource {
	case "env":
		return "Online rekey is unavailable because kman uses the env key source ($KMAN_MASTER_KEY). Rotate $KMAN_MASTER_KEY in your host environment manager (generating a key with kman keygen) while stopped, or switch to a file key source."
	case "systemd-creds":
		return "Online rekey is unavailable because kman uses systemd-creds. Generate a new key with kman keygen, encrypt it with systemd-creds encrypt --name=master.key, update LoadCredentialEncrypted= in your systemd unit, and restart kman."
	case "passphrase":
		return "Online rekey is unavailable because kman uses a passphrase-sealed key file, which requires interactive terminal entry."
	default:
		return "Online rekey is only available when key_source is \"file\"."
	}
}

// UpdateGeoIP downloads, validates, and hot-swaps the active GeoIP databases
// using the configured composition-root callback, then audits geoip.update.
func (s *Service) UpdateGeoIP(ctx context.Context, req GeoIPUpdateRequest) (GeoIPStatus, error) {
	if _, err := caller(ctx); err != nil {
		return GeoIPStatus{}, err
	}
	if req.Source != "" {
		if err := checkGeoIPSourceURL(req.Source); err != nil {
			return GeoIPStatus{}, err
		}
	}
	if s.updateGeoIP == nil {
		return GeoIPStatus{}, errorf(CodeConflict, "GeoIP updates are not configured")
	}
	s.geoipMu.Lock()
	defer s.geoipMu.Unlock()

	before := s.currentGeoIPStatus()
	after, err := s.updateGeoIP(ctx, req.Source)
	if err != nil {
		return GeoIPStatus{}, err
	}
	if after.UpdatedAt != nil {
		now := s.nowUTC()
		if now.After(*after.UpdatedAt) {
			after.AgeDays = int(now.Sub(*after.UpdatedAt) / (24 * time.Hour))
		}
	}
	if err := s.command(ctx, func(tx *store.Tx, _ time.Time) ([]audit, error) {
		return []audit{{action: "geoip.update", kind: "geoip", id: "install", before: before, after: after}}, nil
	}); err != nil {
		return GeoIPStatus{}, err
	}
	return after, nil
}

func checkGeoIPSourceURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return errorf(CodeInvalid, "invalid GeoIP source URL: must be an http or https URL without credentials")
	}
	return nil
}

// RestoreDatabase validates a SQLite backup at src against the active master
// key before touching live files, swaps the store online, reloads vault,
// registry, price overrides, settings, and meter in process, audits
// data.restore, and invalidates all active browser dashboard sessions.
func (s *Service) RestoreDatabase(ctx context.Context, src string) (RestoreResult, error) {
	c, err := caller(ctx)
	if err != nil {
		return RestoreResult{}, err
	}
	if src == "" {
		return RestoreResult{}, errorf(CodeInvalid, "backup file is required")
	}
	if s.vault == nil {
		return RestoreResult{}, errors.New("admin: no vault")
	}
	info, err := store.InspectBackup(ctx, src)
	if err != nil {
		return RestoreResult{}, errorf(CodeInvalid, "%s", err.Error())
	}

	newVault, err := s.unlockBackupVault(ctx, info)
	if err != nil {
		return RestoreResult{}, err
	}
	consumed := false
	defer func() {
		if !consumed && newVault != nil {
			newVault.Close()
		}
	}()

	secrets, err := store.InspectBackupSecrets(ctx, src)
	if err != nil {
		return RestoreResult{}, errorf(CodeInvalid, "%s", err.Error())
	}
	for _, sec := range secrets {
		if err := newVault.Put(sec.ID, vault.Sealed{DataKeyID: sec.DataKeyID, Nonce: sec.Nonce, Ciphertext: sec.Ciphertext}); err != nil {
			return RestoreResult{}, errorf(CodeInvalid, "backup secret %s cannot be decrypted with the active master key: %v", sec.ID, err)
		}
	}

	s.publishing.Lock()
	defer s.publishing.Unlock()

	if err := s.store.Replace(ctx, src); err != nil {
		return RestoreResult{}, err
	}
	settings, hasOp, err := s.loadLocked(ctx, newVault, true)
	if err != nil {
		return RestoreResult{}, err
	}
	consumed = true

	now := s.nowUTC()
	if s.reloadMeter != nil {
		if err := s.reloadMeter(ctx, now); err != nil {
			return RestoreResult{}, err
		}
	}
	if s.onSettingsChange != nil {
		s.onSettingsChange(settings.clone())
	}
	s.unpriced.reset()

	var setupSecret string
	var setupHash [32]byte
	if !hasOp {
		setupSecret, setupHash, err = s.dashboardSecret()
		if err != nil {
			return RestoreResult{}, err
		}
	}

	var revokedIDs []string
	var setupToken string
	err = s.store.Do(ctx, func(tx *store.Tx) error {
		var err error
		revokedIDs, err = tx.RevokeAllDashboardSessions(now)
		if err != nil {
			return err
		}
		if !hasOp {
			txNow := now.UTC().Truncate(time.Millisecond)
			if _, err := tx.DeleteExpiredSetupTokens(txNow); err != nil {
				return err
			}
			row, err := tx.CreateSetupToken(store.SetupToken{
				TokenHash: setupHash[:],
				Purpose:   SetupPurposeSetup,
				CreatedAt: txNow,
				ExpiresAt: txNow.Add(setupTokenLifetime),
			})
			if err != nil {
				return err
			}
			if err := s.appendAuditTx(tx, c, now, audit{
				action: "dashboard.setup_token",
				kind:   "setup_token",
				id:     row.ID,
				after:  setupTokenAudit{ID: row.ID, Purpose: row.Purpose, ExpiresAt: row.ExpiresAt},
			}); err != nil {
				return err
			}
			setupToken = setupSecret
		}
		return s.appendAuditTx(tx, c, now, audit{
			action: "data.restore",
			kind:   "store",
			id:     "install",
			after: restoreAudit{
				SchemaVersion:   info.SchemaVersion,
				InstallID:       info.InstallID,
				DataKeyID:       info.DataKey.ID,
				RevokedSessions: len(revokedIDs),
			},
		})
	})
	if err != nil {
		return RestoreResult{}, err
	}

	s.browserHub.endAllExcept("")
	s.loginLimiter.resetAll()
	if s.alerts != nil {
		s.alerts.Wake()
	}
	return RestoreResult{
		OK:              true,
		SchemaVersion:   info.SchemaVersion,
		InstallID:       info.InstallID,
		DataKeyID:       info.DataKey.ID,
		RevokedSessions: len(revokedIDs),
		NeedsSetup:      !hasOp,
		SetupToken:      setupToken,
	}, nil
}

func (s *Service) unlockBackupVault(ctx context.Context, info store.BackupInfo) (*vault.Vault, error) {
	wk := vault.WrappedKey{
		ID:          info.DataKey.ID,
		Nonce:       info.DataKey.Nonce,
		Wrapped:     info.DataKey.Wrapped,
		Fingerprint: info.DataKey.KEKFingerprint,
	}
	if s.keySource != nil {
		v, err := vault.Unlock(s.keySource, wk, s.vaultOpts)
		if errors.Is(err, vault.ErrWrongMasterKey) {
			return nil, errorf(CodeInvalid, "the active master key does not open this backup (it was made under another master key or before a rekey)")
		}
		return v, err
	}
	var cur store.DataKey
	if err := s.store.Do(ctx, func(tx *store.Tx) error {
		var err error
		cur, err = tx.CurrentDataKey()
		return err
	}); err != nil {
		return nil, err
	}
	if info.DataKey.KEKFingerprint != cur.KEKFingerprint {
		return nil, errorf(CodeInvalid, "the active master key does not open this backup (it was made under another master key or before a rekey)")
	}
	if info.DataKey.ID != cur.ID || !bytes.Equal(info.DataKey.Wrapped, cur.Wrapped) || !bytes.Equal(info.DataKey.Nonce, cur.Nonce) {
		return nil, errorf(CodeConflict, "passphrase key source cannot unwrap a backup with a different data key while running; stop kman to restore")
	}
	return s.vault.Clone()
}

// RekeyMasterKey generates a new master key and data key when key_source is
// "file", reseals every live credential and alert channel in one transaction,
// atomically replaces the master key file (0600), hot-swaps the live vault
// key with zero downtime, and audits vault.rekey. External key sources are
// refused with clear read-only guidance.
func (s *Service) RekeyMasterKey(ctx context.Context) (RekeyResult, error) {
	c, err := caller(ctx)
	if err != nil {
		return RekeyResult{}, err
	}
	if s.keySourceType != "file" || s.masterKeyFile == "" {
		return RekeyResult{}, errorf(CodeConflict, "%s", rekeyGuidance(s.keySourceType))
	}
	if s.vault == nil {
		return RekeyResult{}, errors.New("admin: no vault")
	}

	s.publishing.Lock()
	defer s.publishing.Unlock()

	var old store.DataKey
	var secrets []store.SealedSecret
	if err := s.store.Do(ctx, func(tx *store.Tx) error {
		var err error
		if old, err = tx.CurrentDataKey(); err != nil {
			return err
		}
		secrets, err = tx.SealedSecrets()
		return err
	}); err != nil {
		return RekeyResult{}, err
	}

	var oldKeyBytes []byte
	var readOldErr error
	if oldKeyBytes, readOldErr = os.ReadFile(s.masterKeyFile); readOldErr == nil {
		defer clear(oldKeyBytes)
	}

	from := s.keySource
	if from == nil {
		from = vault.FileSource(s.masterKeyFile)
	}
	newID, err := store.NewID(s.rand, "dek_")
	if err != nil {
		return RekeyResult{}, err
	}
	stored := make([]vault.Stored, len(secrets))
	for i, sec := range secrets {
		stored[i] = vault.Stored{
			ID:     sec.ID,
			Sealed: vault.Sealed{DataKeyID: sec.DataKeyID, Nonce: sec.Nonce, Ciphertext: sec.Ciphertext},
		}
	}
	opts := s.vaultOpts
	if opts.Rand == nil {
		opts.Rand = s.rand
	}
	pendingPath := s.masterKeyFile + ".new"
	to := &pendingFileKeySource{path: pendingPath, rand: opts.Rand}

	wk, resealed, afterVault, err := vault.RekeyWithVault(
		from,
		to,
		vault.WrappedKey{ID: old.ID, Nonce: old.Nonce, Wrapped: old.Wrapped, Fingerprint: old.KEKFingerprint},
		newID,
		stored,
		opts,
	)
	if err != nil {
		if to.written {
			_ = os.Remove(pendingPath)
		}
		return RekeyResult{}, err
	}
	consumed := false
	defer func() {
		if !consumed && afterVault != nil {
			afterVault.Close()
		}
	}()

	for i := range secrets {
		secrets[i].Ciphertext = resealed[i].Ciphertext
		secrets[i].Nonce = resealed[i].Nonce
		secrets[i].DataKeyID = wk.ID
	}

	now := s.nowUTC()
	// Replace masterKeyFile on disk before committing DB or swapping the live
	// vault so a filesystem rename failure leaves DB, disk, and vault untouched.
	if err := os.Rename(pendingPath, s.masterKeyFile); err != nil {
		if to.written {
			_ = os.Remove(pendingPath)
		}
		return RekeyResult{}, fmt.Errorf("replacing %s before database commit failed: %w", s.masterKeyFile, err)
	}
	syncDir(filepath.Dir(s.masterKeyFile))

	err = s.store.Do(ctx, func(tx *store.Tx) error {
		next := store.DataKey{
			ID:             wk.ID,
			Wrapped:        wk.Wrapped,
			Nonce:          wk.Nonce,
			KEKFingerprint: wk.Fingerprint,
			CreatedAt:      now,
		}
		if err := tx.ReplaceDataKey(old.ID, next, secrets, now); err != nil {
			return err
		}
		return s.appendAuditTx(tx, c, now, audit{
			action: "vault.rekey",
			kind:   "data_key",
			id:     next.ID,
			before: rekeyAudit{DataKey: old.ID, KEKFingerprint: old.KEKFingerprint, KeySource: s.keySourceType},
			after:  rekeyAudit{DataKey: next.ID, KEKFingerprint: next.KEKFingerprint, KeySource: s.keySourceType, Secrets: len(secrets)},
		})
	})
	if err != nil {
		if readOldErr == nil {
			if rbErr := writePendingKeyFile(pendingPath, oldKeyBytes); rbErr != nil {
				return RekeyResult{}, errors.Join(err, fmt.Errorf("restore %s failed: %w", s.masterKeyFile, rbErr))
			}
			if rbErr := os.Rename(pendingPath, s.masterKeyFile); rbErr != nil {
				_ = os.Remove(pendingPath)
				return RekeyResult{}, errors.Join(err, fmt.Errorf("restore %s failed: %w", s.masterKeyFile, rbErr))
			}
			syncDir(filepath.Dir(s.masterKeyFile))
		}
		return RekeyResult{}, err
	}

	if err := s.vault.SwapKey(afterVault); err != nil {
		return RekeyResult{}, err
	}
	consumed = true
	if s.alerts != nil {
		s.alerts.Wake()
	}
	return RekeyResult{
		OK:             true,
		DataKeyID:      wk.ID,
		KEKFingerprint: wk.Fingerprint,
		Secrets:        len(secrets),
	}, nil
}

type pendingFileKeySource struct {
	path    string
	rand    io.Reader
	written bool
}

func (k *pendingFileKeySource) String() string { return "new key file " + k.path }

func (k *pendingFileKeySource) MasterKey() ([]byte, error) {
	r := k.rand
	if r == nil {
		r = rand.Reader
	}
	mk := make([]byte, vault.KeySize)
	if _, err := io.ReadFull(r, mk); err != nil {
		clear(mk)
		return nil, err
	}
	content := vault.EncodeMasterKey(mk)
	defer clear(content)
	if err := writePendingKeyFile(k.path, content); err != nil {
		clear(mk)
		return nil, err
	}
	k.written = true
	return mk, nil
}

func writePendingKeyFile(path string, data []byte) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil && runtime.GOOS != "windows" {
		err = f.Chmod(0o600)
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(path)
		return err
	}
	syncDir(filepath.Dir(path))
	return nil
}

func syncDir(dir string) {
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	defer f.Close()
	_ = f.Sync()
}

type unpricedCache struct {
	mu     sync.Mutex
	newest int64
	events []Event
}

func (c *unpricedCache) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.newest = 0
	c.events = nil
}

const (
	unpricedEventLookback = 1000
	unpricedScanBatch     = 500
	unpricedScanPages     = 10
)

func (s *Service) unpricedModels(ctx context.Context) ([]UnpricedModel, error) {
	if s.prices == nil {
		return []UnpricedModel{}, nil
	}
	events, err := s.unpricedRefusals(ctx)
	if err != nil || len(events) == 0 {
		return []UnpricedModel{}, err
	}
	keys, err := s.ListKeys(ctx, KeyQuery{})
	if err != nil {
		return nil, err
	}
	upstreams, err := s.ListUpstreams(ctx)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]Upstream, len(upstreams.Upstreams))
	for _, u := range upstreams.Upstreams {
		byID[u.ID] = u
	}
	of := make(map[string]Upstream, len(keys.Keys))
	names := make(map[string]string, len(keys.Keys))
	for _, k := range keys.Keys {
		if u, ok := byID[k.UpstreamID]; ok {
			of[k.ID] = u
			names[k.ID] = KeyLabel(k.Name, "", k.ID)
		}
	}
	type asked struct{ upstream, model string }
	out := []UnpricedModel{}
	at := map[asked]int{}
	for _, e := range events {
		u, ok := of[e.KeyID]
		if !ok {
			continue
		}
		a := asked{u.ID, e.Model}
		i, seen := at[a]
		if !seen {
			priced, err := s.modelHasPrice(ctx, e.Model, u)
			if err != nil {
				return nil, err
			}
			i = -1
			if !priced {
				i = len(out)
				out = append(out, UnpricedModel{
					Model:    e.Model,
					Upstream: u.Name,
					Preset:   u.Preset,
					LastSeen: e.Time,
					Keys:     []UnpricedModelKey{},
				})
			}
			at[a] = i
		}
		if i < 0 {
			continue
		}
		m := &out[i]
		m.Refused++
		if !slices.ContainsFunc(m.Keys, func(k UnpricedModelKey) bool { return k.ID == e.KeyID }) {
			m.Keys = append(m.Keys, UnpricedModelKey{ID: e.KeyID, Name: names[e.KeyID]})
		}
	}
	return out, nil
}

func (s *Service) unpricedRefusals(ctx context.Context) ([]Event, error) {
	last, err := s.Events(ctx, EventQuery{Limit: 1})
	if err != nil || len(last.Events) == 0 {
		return nil, err
	}
	s.unpriced.mu.Lock()
	defer s.unpriced.mu.Unlock()
	newest := last.Events[0].ID
	if s.unpriced.newest == newest {
		return s.unpriced.events, nil
	}
	if s.unpriced.newest != 0 && newest > s.unpriced.newest {
		fresh, ok, err := s.unpricedRefusalsSince(ctx, s.unpriced.newest)
		if err != nil {
			return nil, err
		}
		if ok {
			combined := slices.Concat(fresh, s.unpriced.events)
			s.unpriced.newest = newest
			s.unpriced.events = combined[:min(len(combined), unpricedEventLookback)]
			return s.unpriced.events, nil
		}
	}
	page, err := s.Events(ctx, EventQuery{Code: RefusedPrice, Limit: unpricedEventLookback})
	if err != nil {
		return nil, err
	}
	s.unpriced.newest = newest
	s.unpriced.events = page.Events
	return s.unpriced.events, nil
}

func (s *Service) unpricedRefusalsSince(ctx context.Context, since int64) ([]Event, bool, error) {
	var found []Event
	var before int64
	for range unpricedScanPages {
		page, err := s.Events(ctx, EventQuery{Before: before, Limit: unpricedScanBatch})
		if err != nil {
			return nil, false, err
		}
		for _, e := range page.Events {
			if e.ID <= since {
				return found, true, nil
			}
			if e.RefusalCode == RefusedPrice {
				found = append(found, e)
			}
		}
		if !page.More {
			return found, true, nil
		}
		before = page.NextBefore
	}
	return nil, false, nil
}

func (s *Service) modelHasPrice(ctx context.Context, model string, u Upstream) (bool, error) {
	if model == "" {
		return false, nil
	}
	list, err := s.ListPrices(ctx, PriceQuery{Model: model})
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(list.Overrides, func(o PriceOverride) bool {
		return o.Model == model && (o.Upstream == "" || o.Upstream == u.Name)
	}) || slices.ContainsFunc(list.Models, func(m PriceModel) bool {
		return m.Model == model && (m.Preset == "" || m.Preset == u.Preset)
	}), nil
}
