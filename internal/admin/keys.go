package admin

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/kiranscript/kman/internal/registry"
	"github.com/kiranscript/kman/internal/store"
	"github.com/kiranscript/kman/internal/token"
)

// The statuses a Key can have, for the transports, which may not import the
// store that owns them.
const (
	KeyActive   = store.KeyActive
	KeyDisabled = store.KeyDisabled
	KeyRevoked  = store.KeyRevoked
)

// Key is a virtual key as the admin API shows it. It never holds the secret,
// which is shown once, in CreatedKey.
type Key struct {
	ID            string          `json:"id" doc:"The key id: the non-secret handle inside the key, and how this API addresses it."`
	Name          string          `json:"name,omitempty" doc:"An optional label, unique among keys not revoked."`
	Kind          string          `json:"kind" doc:"standard, or canary: a key with no credential that forwards nothing and raises an alert when used. A canary is not in the list of keys; GET /canaries lists them."`
	UpstreamID    string          `json:"upstream_id,omitempty"`
	Upstream      string          `json:"upstream,omitempty" doc:"The upstream's name. Absent once a revoked key's upstream is deleted."`
	CredentialID  string          `json:"credential_id,omitempty"`
	Credential    string          `json:"credential,omitempty" doc:"The credential's name. Absent once a revoked key's credential is deleted."`
	Status        string          `json:"status" doc:"active, disabled or revoked."`
	Expired       bool            `json:"expired" doc:"Whether its expiry has passed, whatever its status."`
	Note          string          `json:"note,omitempty"`
	Tags          []string        `json:"tags"`
	Policy        json.RawMessage `json:"policy" doc:"The key's policy, a JSON object: empty until it is edited."`
	PolicyVersion int             `json:"policy_version" doc:"The version of the policy format the policy is in."`
	ExpiresAt     time.Time       `json:"expires_at" doc:"When the key stops working. Every key has one: there is no never. A canary has none, and shows the zero time."`
	CreatedAt     time.Time       `json:"created_at"`
	Spend         *KeySpend       `json:"spend,omitempty" doc:"What the key has spent today and this month, beside its caps. Shown when the key is read, and not in the audit log."`
	LastSeen      *KeyLastSeen    `json:"last_seen,omitempty" doc:"When the key was last used, forwarded or refused, and from where. Absent for a key never used. Shown when the key is read or listed, and not in the audit log."`
	Revision      string          `json:"revision,omitempty" doc:"Stands for the key's policy and expiry: it changes when either does, and with nothing else. Give it to an update as if_revision to have the update refused if either has changed since. Shown when the key is read, listed or updated, and not in the audit log."`
}

// KeyLastSeen is a key's latest request, as its places keep it: it outlives the
// events. A field is absent when that request showed none. It holds no client
// address.
type KeyLastSeen struct {
	At      time.Time `json:"at"`
	Country string    `json:"country,omitempty" doc:"ISO 3166-1 alpha-2 country code, when there is a country database that knows the address."`
	ASN     string    `json:"asn,omitempty" doc:"The autonomous system number, when there is an ASN database that knows the address."`
	ASOrg   string    `json:"as_org,omitempty" doc:"The autonomous system's organisation, from the ASN database."`
	Client  string    `json:"client,omitempty" doc:"The client: the User-Agent reduced to a product and major version, or none."`
}

// KeySpend is what a key has spent today and this month. A request counts when it has been charged, whether or
// not the spend has reached the store yet.
type KeySpend struct {
	Today SpendPeriod `json:"today"`
	Month SpendPeriod `json:"month"`
	// WarnPercents is in a read of one key alone.
	WarnPercents []int `json:"warn_percents,omitempty" doc:"In a read of one key: the percentages of a cap or soft budget that raise a warning when crossed, the key's own or the install's. Absent for none."`
}

// SpendPeriod is a key's spend in one day or month of the spend_timezone, with its cap.
type SpendPeriod struct {
	Period            string `json:"period" doc:"The day, such as 2026-11-11, or the month, such as 2026-11."`
	CostMicro         int64  `json:"cost_micro" doc:"What has been charged, in microdollars, estimated_micro included."`
	EstimatedMicro    int64  `json:"estimated_micro" doc:"The part of cost_micro charged as an estimate: the whole reservation, for a response that was cut off or reported no usage."`
	ReservedMicro     int64  `json:"reserved_micro" doc:"Held for requests in flight. A cap counts it as it counts cost_micro."`
	Requests          int64  `json:"requests" doc:"Requests charged."`
	UnmeteredRequests int64  `json:"unmetered_requests" doc:"Requests forwarded that could not be metered, whose cost is unknown and so is not in cost_micro."`
	CapMicro          int64  `json:"cap_micro,omitempty" doc:"The key's cap for the period, in microdollars. Absent for none."`
	ProjectedMicro    int64  `json:"projected_micro,omitempty" doc:"For the month, in a read of one key: what the month is on course to cost, which is cost_micro plus the daily average of the last 7 days for each day left, as the budget_projection alert counts it. Absent when it is nothing."`
}

// CreatedKey is a new key and its secret, which is shown only this once.
type CreatedKey struct {
	ProxyURL    string `json:"proxy_url,omitempty" doc:"The running proxy origin on the kman host, including its bound port."`
	Key         Key    `json:"key"`
	Secret      Secret `json:"secret" doc:"The virtual key itself (kmn_...). kman keeps only its hash, so it is shown only this once."`
	SDKEnv      string `json:"sdk_env,omitempty" doc:"The variable an SDK for its upstream reads the key from."`
	SDKBasePath string `json:"sdk_base_path,omitempty" doc:"Appended to kman's proxy URL to make an SDK's base URL."`
}

// KeyList is every key, or the one a name finds, oldest first.
type KeyList struct {
	Keys []Key `json:"keys"`
}

// KeyQuery filters the list of keys.
type KeyQuery struct {
	Name string `json:"-" query:"name" doc:"Only the key not revoked with this name."`
}

// KeyRef names a key by its key id.
type KeyRef struct {
	ID string `json:"-" path:"id" doc:"The key id."`
}

// CreateKeyRequest is a new virtual key on an upstream.
type CreateKeyRequest struct {
	Name       string          `json:"name,omitempty" doc:"An optional label: 1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit, unique among keys not revoked."`
	Upstream   string          `json:"upstream" doc:"The upstream's name or id."`
	Credential string          `json:"credential,omitempty" doc:"The credential's name or id. Needed when the upstream has more than one."`
	TTLSeconds *int64          `json:"ttl_seconds,omitempty" doc:"How long the key stays valid from now, at most the maximum key lifetime. Defaults to the default key TTL."`
	Note       string          `json:"note,omitempty" doc:"Free text of at most 1024 bytes, with no control characters."`
	Tags       []string        `json:"tags,omitempty" doc:"At most 32 labels of a-z, 0-9, '.', '_', ':' and '-'."`
	Policy     json.RawMessage `json:"policy,omitempty" doc:"The key's policy, a JSON object. Defaults to the empty policy."`
}

// KeyUpdate changes what it gives of a key, and leaves the rest.
type KeyUpdate struct {
	ID         string          `json:"-" path:"id" doc:"The key id."`
	Name       *string         `json:"name,omitempty" doc:"A new name, or empty for none."`
	Note       *string         `json:"note,omitempty" doc:"A new note, or empty for none."`
	Tags       *[]string       `json:"tags,omitempty" doc:"The new tags, which replace the old ones."`
	TTLSeconds *int64          `json:"ttl_seconds,omitempty" doc:"A new expiry, this long from now. It may not be later than the key's creation plus the maximum key lifetime, unless that shortens the key's life."`
	Policy     json.RawMessage `json:"policy,omitempty" doc:"The new policy, a JSON object, which replaces the old one."`
	IfRevision string          `json:"if_revision,omitempty" doc:"Make the update only if the key still has this revision, so that its policy and expiry are as they were when it was read: otherwise it is refused as a conflict and changes nothing."`
}

// Limits on a key's note and tags.
const (
	maxNote = 1024
	maxTags = 32
)

// tagRule is the rule for a tag: a name that may also hold ':', as in team:ml.
var tagRule = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]{0,62}$`)

func checkNote(note string) error {
	if len(note) > maxNote {
		return errorf(CodeInvalid, "the note is over %d bytes", maxNote)
	}
	if strings.ContainsFunc(note, unicode.IsControl) {
		return errorf(CodeInvalid, "the note holds a control character, such as a line break")
	}
	return nil
}

func checkTags(tags []string) error {
	if len(tags) > maxTags {
		return errorf(CodeInvalid, "a key has at most %d tags", maxTags)
	}
	for i, t := range tags {
		if !tagRule.MatchString(t) {
			return errorf(CodeInvalid, "tag %q: use 1 to 63 of a-z, 0-9, '.', '_', ':' and '-', starting with a letter or digit", t)
		}
		if slices.Contains(tags[:i], t) {
			return errorf(CodeInvalid, "tag %q is given twice", t)
		}
	}
	return nil
}

func marshalTags(tags []string) (string, error) {
	if tags == nil {
		tags = []string{}
	}
	raw, err := json.Marshal(tags)
	if err != nil {
		return "", fmt.Errorf("admin: marshal tags: %w", err)
	}
	return string(raw), nil
}

// normalizePolicy is raw as policy would store it, with its version.
func (s *Service) normalizePolicy(raw []byte) (int, string, error) {
	if s.policy == nil {
		return 0, "", errors.New("admin: no policy rules")
	}
	version, normalized, err := s.policy(raw)
	if err != nil {
		return 0, "", errorf(CodeInvalid, "%v", err)
	}
	return version, string(normalized), nil
}

// checkTTL refuses a time to live that is no time at all, or that is past
// max. There is no value for a key that never expires.
func checkTTL(ttl, max int64) error {
	if ttl <= 0 {
		return errorf(CodeInvalid, "ttl_seconds must be above 0: every key expires, within the maximum key lifetime of %d seconds", max)
	}
	if ttl > max {
		return errorf(CodeInvalid, "a TTL of %d seconds is past the maximum key lifetime of %d seconds", ttl, max)
	}
	return nil
}

// seconds is n seconds as a duration. Callers keep n within maxLifetime.
func seconds(n int64) time.Duration { return time.Duration(n) * time.Second }

// A FieldProblem is what is wrong with one field of a request.
type FieldProblem struct {
	Field, Message string
}

// CheckKeyRequest says what is wrong with a new key's name, note and tags, in
// that order: the rules CreateKey keeps for them, for a form to show beside
// each field. It reads nothing, so a name already taken is not found here.
func CheckKeyRequest(req CreateKeyRequest) []FieldProblem {
	var out []FieldProblem
	check := func(field string, err error) {
		if err != nil {
			out = append(out, FieldProblem{Field: field, Message: err.Error()})
		}
	}
	if req.Name != "" {
		check("name", checkName("key", req.Name))
	}
	check("note", checkNote(req.Note))
	check("tags", checkTags(req.Tags))
	return out
}

// CreateKey mints a new virtual key on an upstream. The secret is returned
// once, here: only its hash is stored.
func (s *Service) CreateKey(ctx context.Context, req CreateKeyRequest) (CreatedKey, error) {
	if req.Upstream == "" {
		return CreatedKey{}, errorf(CodeInvalid, "a key needs an upstream")
	}
	if problems := CheckKeyRequest(req); len(problems) > 0 {
		return CreatedKey{}, errorf(CodeInvalid, "%s", problems[0].Message)
	}
	tags, err := marshalTags(req.Tags)
	if err != nil {
		return CreatedKey{}, err
	}
	raw := []byte(req.Policy)
	if req.Policy == nil {
		raw = []byte(`{}`)
	}
	version, policy, err := s.normalizePolicy(raw)
	if err != nil {
		return CreatedKey{}, err
	}
	id, err := token.NewKeyIDFrom(s.rand)
	if err != nil {
		return CreatedKey{}, err
	}
	minted, err := token.MintVirtualKeyFrom(id, s.rand)
	if err != nil {
		return CreatedKey{}, err
	}
	var out CreatedKey
	fx := &effects{}
	err = s.commandWith(ctx, fx, func(tx *store.Tx, now time.Time) ([]audit, error) {
		settings, err := s.loadSettings(tx)
		if err != nil {
			return nil, err
		}
		ttl := settings.DefaultKeyTTLSeconds
		if req.TTLSeconds != nil {
			ttl = *req.TTLSeconds
		}
		if err := checkTTL(ttl, settings.MaxKeyLifetimeSeconds); err != nil {
			return nil, err
		}
		u, err := upstreamByRef(tx, req.Upstream)
		if err != nil {
			return nil, err
		}
		cred, err := keyCredential(tx, u, req.Credential)
		if err != nil {
			return nil, err
		}
		k, err := tx.CreateKey(store.VirtualKey{ID: string(id), Name: req.Name, CredentialID: cred.ID, Note: req.Note, TagsJSON: tags,
			PolicyJSON: policy, PolicyVersion: version, ExpiresAt: now.Add(seconds(ttl)), CreatedAt: now}, minted.Hash[:])
		if err != nil {
			return nil, fromStore(err, "key "+cmp.Or(req.Name, string(id)))
		}
		published, err := publishedKey(tx, k)
		if err != nil {
			return nil, err
		}
		fx.change.Keys = append(fx.change.Keys, published)
		dto, err := keyDTO(k, now, keyNames{cred.ID: {u.ID, u.Name, cred.Name}})
		if err != nil {
			return nil, err
		}
		out = CreatedKey{Key: dto, Secret: Secret(minted.Reveal()), SDKEnv: u.SDKEnv, SDKBasePath: u.SDKBasePath}
		if s.proxyURL != nil {
			out.ProxyURL = s.proxyURL()
		}
		return []audit{{action: "key.create", kind: "key", id: k.ID, after: dto}}, nil
	})
	if err != nil {
		return CreatedKey{}, err
	}
	return out, nil
}

// keyCredential is the credential a new key on u uses: the one ref names, or
// else u's only one.
func keyCredential(tx *store.Tx, u store.Upstream, ref string) (store.Credential, error) {
	if ref != "" {
		c, err := credentialByRef(tx, ref)
		if err != nil {
			return store.Credential{}, err
		}
		if c.UpstreamID != u.ID {
			return store.Credential{}, errorf(CodeInvalid, "credential %s is not on upstream %s", c.Name, u.Name)
		}
		return c, nil
	}
	all, err := tx.Credentials()
	if err != nil {
		return store.Credential{}, err
	}
	var on []store.Credential
	var names []string
	for _, c := range all {
		if c.UpstreamID == u.ID {
			on = append(on, c)
			names = append(names, c.Name)
		}
	}
	switch len(on) {
	case 0:
		return store.Credential{}, errorf(CodeConflict, "upstream %s has no credential: add one in the dashboard Upstreams page or via POST /admin/v1/credentials", u.Name)
	case 1:
		return on[0], nil
	}
	return store.Credential{}, errorf(CodeInvalid, "upstream %s has %d credentials: name one of %s", u.Name, len(on), strings.Join(names, ", "))
}

// ListKeys returns every key but the canaries, oldest first, or the key not
// revoked with req.Name, a canary included. The list has no key when no key has
// that name.
func (s *Service) ListKeys(ctx context.Context, req KeyQuery) (KeyList, error) {
	out := KeyList{Keys: []Key{}}
	now := s.now()
	err := s.read(ctx, func(tx *store.Tx) error {
		var rows []store.VirtualKey
		var err error
		if req.Name != "" {
			var k store.VirtualKey // by name, a canary is found too, so a command can be given its name
			switch k, err = tx.KeyByName(req.Name); {
			case isNotFound(err):
				return nil
			case err != nil:
				return err
			}
			rows = []store.VirtualKey{k}
		} else if rows, err = tx.Keys(); err != nil {
			return err
		}
		names, err := liveKeyNames(tx)
		if err != nil {
			return err
		}
		seen, err := tx.LastSightings("")
		if err != nil {
			return err
		}
		for _, k := range rows {
			if k.Kind == store.KeyCanary && req.Name == "" {
				continue // a canary is not a key at risk: /admin/v1/canaries shows them
			}
			dto, err := keyDTO(k, now, names)
			if err != nil {
				return err
			}
			out.Keys = append(out.Keys, withRevision(withLastSeen(s.withSpend(dto), seen), k))
		}
		return nil
	})
	return out, err
}

// GetKey returns one key, by its key id.
func (s *Service) GetKey(ctx context.Context, req KeyRef) (Key, error) {
	var out Key
	now := s.now()
	err := s.read(ctx, func(tx *store.Tx) error {
		k, err := tx.Key(req.ID)
		if err != nil {
			return fromStore(err, "key "+req.ID)
		}
		names, err := liveKeyNames(tx)
		if err != nil {
			return err
		}
		dto, err := keyDTO(k, now, names)
		if err != nil {
			return err
		}
		seen, err := tx.LastSightings(k.ID)
		if err != nil {
			return err
		}
		out = withRevision(withLastSeen(s.withSpend(dto), seen), k)
		return s.forecast(tx, &out)
	})
	return out, err
}

// withSpend adds what the key has spent, when there is a meter to ask. It is for what
// the API shows and not for what it records.
func (s *Service) withSpend(k Key) Key {
	if s.spend != nil {
		spend := s.spend(k.ID, string(k.Policy))
		k.Spend = &spend
	}
	return k
}

// forecast adds to a key's spend what a read of it alone says: where its month
// is heading, and the percentages that warn.
func (s *Service) forecast(tx *store.Tx, k *Key) error {
	if k.Spend == nil || k.Kind == store.KeyCanary {
		return nil
	}
	var policy struct {
		SoftBudgetPercents []int `json:"soft_budget_percents"`
	}
	if err := json.Unmarshal(k.Policy, &policy); err != nil {
		return fmt.Errorf("admin: key %s: policy: %w", k.ID, err)
	}
	if k.Spend.WarnPercents = policy.SoftBudgetPercents; len(k.Spend.WarnPercents) == 0 {
		settings, err := s.loadSettings(tx)
		if err != nil {
			return err
		}
		k.Spend.WarnPercents = settings.SoftBudgetPercents
	}
	if k.Spend.Today.Period == "" {
		return nil // no meter has said what today is
	}
	p, err := store.ProjectionFrom(k.Spend.Today.Period)
	if err != nil {
		return err
	}
	rows, err := tx.SpendSince(p.RecentDays[0])
	if err != nil {
		return err
	}
	byDay := map[string]int64{}
	for _, r := range rows {
		if r.KeyID == k.ID {
			byDay[r.Day] += r.CostMicro
		}
	}
	k.Spend.Month.ProjectedMicro, _ = p.Month(k.Spend.Month.CostMicro, byDay)
	return nil
}

// withLastSeen adds where the key was last seen, from the sightings read with
// it. Like spend, it is for what the API shows and not for what it records.
func withLastSeen(k Key, seen map[string]store.Sighting) Key {
	if s, ok := seen[k.ID]; ok {
		k.LastSeen = &KeyLastSeen{At: s.At, Country: s.Country, ASN: s.ASN, ASOrg: s.ASOrg, Client: s.Client}
	}
	return k
}

// withRevision adds what stands for the row's policy and expiry. Like spend, it
// is for what the API shows and not for what it records.
func withRevision(k Key, row store.VirtualKey) Key {
	k.Revision = revision(row)
	return k
}

// revision stands for what an update's policy and ttl_seconds replace: the
// policy, in the version it is stored in, and the expiry.
func revision(k store.VirtualKey) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%d %d %s", k.PolicyVersion, k.ExpiresAt.UnixNano(), k.PolicyJSON))
	return hex.EncodeToString(sum[:8])
}

// UpdateKey changes what req gives. An update that changes nothing records
// nothing. A revoked key is over, so it cannot be updated. With IfRevision, the
// update is made only to the policy and expiry that revision stands for.
func (s *Service) UpdateKey(ctx context.Context, req KeyUpdate) (Key, error) {
	if req.Name == nil && req.Note == nil && req.Tags == nil && req.TTLSeconds == nil && req.Policy == nil {
		return Key{}, errorf(CodeInvalid, "the update changes nothing")
	}
	if req.Name != nil && *req.Name != "" {
		if err := checkName("key", *req.Name); err != nil {
			return Key{}, err
		}
	}
	if req.Note != nil {
		if err := checkNote(*req.Note); err != nil {
			return Key{}, err
		}
	}
	if req.Tags != nil {
		if err := checkTags(*req.Tags); err != nil {
			return Key{}, err
		}
	}
	var out Key
	fx := &effects{}
	err := s.commandWith(ctx, fx, func(tx *store.Tx, now time.Time) ([]audit, error) {
		before, err := tx.Key(req.ID)
		if err != nil {
			return nil, fromStore(err, "key "+req.ID)
		}
		if before.Status == store.KeyRevoked {
			return nil, errorf(CodeConflict, "key %s is revoked", req.ID)
		}
		if err := refuseCanary(before); err != nil {
			return nil, err
		}
		if req.IfRevision != "" && req.IfRevision != revision(before) {
			return nil, errorf(CodeConflict, "nothing was changed: the policy or expiry of key %s changed since the revision given. "+
				"Read the key again in the dashboard or via GET /admin/v1/keys/%s, and make the update from what it holds now", req.ID, req.ID)
		}
		row := before
		set(&row.Name, req.Name)
		set(&row.Note, req.Note)
		if req.Tags != nil {
			if row.TagsJSON, err = marshalTags(*req.Tags); err != nil {
				return nil, err
			}
		}
		if req.Policy != nil {
			if row.PolicyVersion, row.PolicyJSON, err = s.normalizePolicy(req.Policy); err != nil {
				return nil, err
			}
		}
		if req.TTLSeconds != nil {
			if row.ExpiresAt, err = s.extendedExpiry(tx, before, *req.TTLSeconds, now); err != nil {
				return nil, err
			}
		}
		names, err := liveKeyNames(tx)
		if err != nil {
			return nil, err
		}
		prior, err := keyDTO(before, now, names)
		if err != nil {
			return nil, err
		}
		if row == before {
			out = withRevision(prior, before)
			return nil, nil
		}
		k, err := tx.UpdateKey(row)
		if err != nil {
			return nil, fromStore(err, "key "+row.Name)
		}
		published, err := publishedKey(tx, k)
		if err != nil {
			return nil, err
		}
		fx.change.Keys = append(fx.change.Keys, published)
		if out, err = keyDTO(k, now, names); err != nil {
			return nil, err
		}
		recorded := []audit{{action: "key.update", kind: "key", id: k.ID, before: prior, after: out}}
		out = withRevision(out, k)
		return recorded, nil
	})
	if err != nil {
		return Key{}, err
	}
	return out, nil
}

// extendedExpiry is when k would expire ttl seconds from now. The maximum key
// lifetime counts from the key's creation, so repeated updates cannot keep a
// key alive past it. A key already past a since-lowered maximum may still be
// brought closer to it.
func (s *Service) extendedExpiry(tx *store.Tx, k store.VirtualKey, ttl int64, now time.Time) (time.Time, error) {
	settings, err := s.loadSettings(tx)
	if err != nil {
		return time.Time{}, err
	}
	if ttl <= 0 || ttl > maxLifetime {
		return time.Time{}, checkTTL(ttl, min(settings.MaxKeyLifetimeSeconds, maxLifetime))
	}
	expires, limit := now.Add(seconds(ttl)), k.CreatedAt.Add(seconds(settings.MaxKeyLifetimeSeconds))
	if expires.After(limit) && !expires.Before(k.ExpiresAt) {
		return time.Time{}, errorf(CodeInvalid, "the key may not outlive %s, its creation plus the maximum key lifetime; to go past that, create a new key",
			limit.UTC().Format(time.DateOnly))
	}
	return expires, nil
}

// keyName is what a key shows of its credential.
type keyName struct{ upstreamID, upstream, credential string }

// keyNames is the keyName of each credential, by credential id.
type keyNames map[string]keyName

// liveKeyNames reads keyNames for every live credential.
func liveKeyNames(tx *store.Tx) (keyNames, error) {
	creds, err := tx.Credentials()
	if err != nil {
		return nil, err
	}
	upstreams, err := tx.Upstreams()
	if err != nil {
		return nil, err
	}
	out := keyNames{}
	for _, c := range creds {
		i := slices.IndexFunc(upstreams, func(u store.Upstream) bool { return u.ID == c.UpstreamID })
		if i >= 0 {
			out[c.ID] = keyName{upstreams[i].ID, upstreams[i].Name, c.Name}
		}
	}
	return out, nil
}

// keyDTO is the row as the API shows it at now.
func keyDTO(k store.VirtualKey, now time.Time, names keyNames) (Key, error) {
	tags := []string{}
	if err := json.Unmarshal([]byte(k.TagsJSON), &tags); err != nil {
		return Key{}, fmt.Errorf("admin: key %s: tags: %w", k.ID, err)
	}
	n := names[k.CredentialID]
	// A key that has no expiry, which only a canary has, has not expired.
	return Key{ID: k.ID, Name: k.Name, Kind: k.Kind, UpstreamID: n.upstreamID, Upstream: n.upstream, CredentialID: k.CredentialID, Credential: n.credential,
		Status: k.Status, Expired: !k.ExpiresAt.IsZero() && !now.Before(k.ExpiresAt), Note: k.Note, Tags: tags,
		Policy: json.RawMessage(k.PolicyJSON), PolicyVersion: k.PolicyVersion, ExpiresAt: k.ExpiresAt, CreatedAt: k.CreatedAt}, nil
}

// publishedKey is the row as the request path reads it, with the hashes of the
// secrets that can authenticate it, so a request needs no store read. A retired
// secret never authenticates: its hash goes apart, only so that the use of one
// can be recognised.
func publishedKey(tx *store.Tx, k store.VirtualKey) (registry.Key, error) {
	stored, err := tx.KeySecrets(k.ID)
	if err != nil {
		return registry.Key{}, err
	}
	secrets := make([]registry.KeySecret, 0, 2)
	var retired []registry.RetiredSecret
	var newer time.Time // when the secret after this one was made: they come newest first
	for _, s := range stored {
		if len(s.Hash) != len(token.Hash{}) {
			return registry.Key{}, fmt.Errorf("key %s: a secret hash of %d bytes", k.ID, len(s.Hash))
		}
		hash := token.Hash(s.Hash)
		if s.State != store.SecretRetired {
			secrets = append(secrets, registry.KeySecret{Hash: hash, ValidUntil: s.ValidUntil})
		}
		// A previous secret is retired by time alone, when its grace ends, and
		// nothing is published then: its times are given now.
		if s.State != store.SecretCurrent && !s.ValidUntil.IsZero() {
			until := s.ForgetAt
			if until.IsZero() {
				until = s.ValidUntil.Add(retiredFor)
			}
			replaced := newer
			if replaced.IsZero() {
				replaced = s.CreatedAt
			}
			retired = append(retired, registry.RetiredSecret{Hash: hash, ReplacedAt: replaced, From: s.ValidUntil, Until: until})
		}
		newer = s.CreatedAt
	}
	return registry.Key{ID: k.ID, Name: k.Name, CredentialID: k.CredentialID, Status: k.Status, Secrets: secrets, Retired: retired, ExpiresAt: k.ExpiresAt,
		Policy: k.PolicyJSON, PolicyVersion: k.PolicyVersion, Generation: k.Generation}, nil
}
