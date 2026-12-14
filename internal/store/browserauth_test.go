package store_test

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/store"
)

func TestOperatorAuthSetAndRead(t *testing.T) {
	s := open(t)
	do(t, s, func(tx *store.Tx) error {
		has, err := tx.HasOperatorPassword()
		if err != nil {
			return err
		}
		if has {
			t.Error("HasOperatorPassword = true on fresh DB, want false")
		}
		if _, err := tx.OperatorAuth(); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("OperatorAuth = %v, want ErrNotFound", err)
		}
		return nil
	})

	created := store.OperatorAuth{
		PasswordHash: "$argon2id$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA",
		ArgonTime:    3,
		ArgonMemory:  65536,
		ArgonThreads: 1,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	var got store.OperatorAuth
	do(t, s, func(tx *store.Tx) (err error) {
		got, err = tx.SetOperatorAuth(created)
		return err
	})
	if got.PasswordHash != created.PasswordHash || got.ArgonTime != 3 || got.ArgonMemory != 65536 || got.ArgonThreads != 1 ||
		!got.CreatedAt.Equal(now) || !got.UpdatedAt.Equal(now) {
		t.Errorf("SetOperatorAuth = %+v, want %+v", got, created)
	}

	later := now.Add(time.Hour)
	updated := store.OperatorAuth{
		PasswordHash: "$argon2id$v=19$m=131072,t=4,p=2$bmV3$aGFzaDI",
		ArgonTime:    4,
		ArgonMemory:  131072,
		ArgonThreads: 2,
		CreatedAt:    later, // upsert keeps the original CreatedAt
		UpdatedAt:    later,
	}
	do(t, s, func(tx *store.Tx) error {
		has, err := tx.HasOperatorPassword()
		if err != nil || !has {
			t.Errorf("HasOperatorPassword = %v, %v; want true", has, err)
		}
		got, err = tx.SetOperatorAuth(updated)
		return err
	})
	if got.PasswordHash != updated.PasswordHash || got.ArgonTime != 4 || got.ArgonMemory != 131072 || got.ArgonThreads != 2 ||
		!got.CreatedAt.Equal(now) || !got.UpdatedAt.Equal(later) {
		t.Errorf("updated OperatorAuth = %+v, want CreatedAt preserved (%v) and UpdatedAt (%v)", got, now, later)
	}
}

func TestDashboardSessionsLifecycle(t *testing.T) {
	s := open(t)
	h1 := hash32(1)
	h2 := hash32(2)
	h3 := hash32(3)

	var s1, s2, s3 store.DashboardSession
	do(t, s, func(tx *store.Tx) (err error) {
		s1, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash:  h1,
			CreatedAt:  now,
			LastUsedAt: now,
			IdleUntil:  now.Add(12 * time.Hour),
			ExpiresAt:  now.Add(7 * 24 * time.Hour),
			Remembered: false,
			Client:     "chrome/131",
			ClientIP:   "127.0.0.1",
		})
		if err != nil {
			return err
		}
		s2, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash:  h2,
			CreatedAt:  now.Add(time.Minute),
			LastUsedAt: now.Add(time.Minute),
			IdleUntil:  now.Add(12*time.Hour + time.Minute),
			ExpiresAt:  now.Add(30 * 24 * time.Hour),
			Remembered: true,
			Client:     "firefox/133",
			ClientIP:   "10.0.0.5",
		})
		if err != nil {
			return err
		}
		s3, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash:  h3,
			CreatedAt:  now.Add(2 * time.Minute),
			LastUsedAt: now.Add(2 * time.Minute),
			IdleUntil:  now.Add(12*time.Hour + 2*time.Minute),
			ExpiresAt:  now.Add(7 * 24 * time.Hour),
			Remembered: false,
			Client:     "curl/8",
			ClientIP:   "::1",
		})
		return err
	})

	if !strings.HasPrefix(s1.ID, "ds_") || !bytes.Equal(s1.TokenHash, h1) || s1.Remembered || !s2.Remembered {
		t.Fatalf("created sessions look wrong: s1=%+v s2=%+v", s1, s2)
	}

	// Duplicate hash is ErrConflict.
	err := s.Do(t.Context(), func(tx *store.Tx) error {
		_, err := tx.CreateDashboardSession(store.DashboardSession{
			TokenHash: h1, CreatedAt: now, LastUsedAt: now,
			IdleUntil: now.Add(time.Hour), ExpiresAt: now.Add(time.Hour),
		})
		return err
	})
	if !errors.Is(err, store.ErrConflict) {
		t.Errorf("duplicate token hash = %v, want ErrConflict", err)
	}

	// Lookup by ID and hash.
	do(t, s, func(tx *store.Tx) error {
		byID, err := tx.DashboardSession(s2.ID)
		if err != nil {
			return err
		}
		byHash, err := tx.DashboardSessionByHash(h2)
		if err != nil {
			return err
		}
		if byID.ID != s2.ID || byHash.ID != s2.ID || byHash.Client != "firefox/133" || byHash.ClientIP != "10.0.0.5" {
			t.Errorf("lookup mismatch: byID=%+v byHash=%+v", byID, byHash)
		}
		return nil
	})

	// Touch and elevate s1.
	tUsed := now.Add(2 * time.Hour)
	tIdle := tUsed.Add(12 * time.Hour)
	tElev := tUsed.Add(5 * time.Minute)
	do(t, s, func(tx *store.Tx) error {
		touched, err := tx.TouchDashboardSession(s1.ID, tUsed, tIdle)
		if err != nil {
			return err
		}
		if !touched.LastUsedAt.Equal(tUsed) || !touched.IdleUntil.Equal(tIdle) {
			t.Errorf("Touch = %+v, want LastUsedAt=%v IdleUntil=%v", touched, tUsed, tIdle)
		}
		elevated, err := tx.ElevateDashboardSession(s1.ID, tElev)
		if err != nil {
			return err
		}
		if !elevated.ElevatedUntil.Equal(tElev) {
			t.Errorf("Elevate = %+v, want ElevatedUntil=%v", elevated, tElev)
		}
		return nil
	})

	// Active list at now+12h+3m: s2 and s3 are idle-expired (idle_until <= checkNow), s1 was touched so still active.
	checkNow := now.Add(12*time.Hour + 3*time.Minute)
	do(t, s, func(tx *store.Tx) error {
		active, err := tx.ListActiveDashboardSessions(checkNow)
		if err != nil {
			return err
		}
		if len(active) != 1 || active[0].ID != s1.ID {
			t.Errorf("ListActive at %v = %+v, want only %s", checkNow, active, s1.ID)
		}
		// DeleteExpiredDashboardSessions removes s2 and s3.
		deleted, err := tx.DeleteExpiredDashboardSessions(checkNow)
		if err != nil {
			return err
		}
		slices.Sort(deleted)
		wantDeleted := []string{s2.ID, s3.ID}
		slices.Sort(wantDeleted)
		if !slices.Equal(deleted, wantDeleted) {
			t.Errorf("DeleteExpired = %v, want %v", deleted, wantDeleted)
		}
		// s1 is still alive.
		if _, err := tx.DashboardSession(s1.ID); err != nil {
			t.Errorf("s1 unexpectedly deleted: %v", err)
		}
		return nil
	})

	// Revoke others and revoke all.
	var s4, s5 store.DashboardSession
	do(t, s, func(tx *store.Tx) (err error) {
		s4, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash: hash32(4), CreatedAt: checkNow, LastUsedAt: checkNow,
			IdleUntil: checkNow.Add(12 * time.Hour), ExpiresAt: checkNow.Add(7 * 24 * time.Hour),
		})
		if err != nil {
			return err
		}
		s5, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash: hash32(5), CreatedAt: checkNow, LastUsedAt: checkNow,
			IdleUntil: checkNow.Add(12 * time.Hour), ExpiresAt: checkNow.Add(7 * 24 * time.Hour),
		})
		return err
	})

	do(t, s, func(tx *store.Tx) error {
		revokedOthers, err := tx.RevokeOtherDashboardSessions(s4.ID, checkNow)
		if err != nil {
			return err
		}
		slices.Sort(revokedOthers)
		want := []string{s1.ID, s5.ID}
		slices.Sort(want)
		if !slices.Equal(revokedOthers, want) {
			t.Errorf("RevokeOther = %v, want %v", revokedOthers, want)
		}
		// Revoking s1 again is ErrNotFound.
		if _, err := tx.RevokeDashboardSession(s1.ID, checkNow); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("re-revoke s1 = %v, want ErrNotFound", err)
		}
		// Touching/elevating a revoked session is ErrNotFound.
		if _, err := tx.TouchDashboardSession(s1.ID, checkNow, checkNow.Add(time.Hour)); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("touch revoked s1 = %v, want ErrNotFound", err)
		}
		if _, err := tx.ElevateDashboardSession(s1.ID, checkNow.Add(time.Minute)); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("elevate revoked s1 = %v, want ErrNotFound", err)
		}
		// Revoke all remaining (only s4).
		revokedAll, err := tx.RevokeAllDashboardSessions(checkNow)
		if err != nil {
			return err
		}
		if !slices.Equal(revokedAll, []string{s4.ID}) {
			t.Errorf("RevokeAll = %v, want [%s]", revokedAll, s4.ID)
		}
		return nil
	})
}

func TestSetupTokensLifecycle(t *testing.T) {
	s := open(t)
	h1 := hash32(11)
	h2 := hash32(12)
	h3 := hash32(13)

	var st1, st2, st3 store.SetupToken
	do(t, s, func(tx *store.Tx) (err error) {
		st1, err = tx.CreateSetupToken(store.SetupToken{
			TokenHash: h1, Purpose: store.SetupPurposeSetup, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
		})
		if err != nil {
			return err
		}
		st2, err = tx.CreateSetupToken(store.SetupToken{
			TokenHash: h2, Purpose: store.SetupPurposeReset, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
		})
		if err != nil {
			return err
		}
		st3, err = tx.CreateSetupToken(store.SetupToken{
			TokenHash: h3, Purpose: store.SetupPurposeReset, CreatedAt: now, ExpiresAt: now.Add(30 * time.Minute),
		})
		return err
	})

	if !strings.HasPrefix(st1.ID, "st_") || st1.Purpose != "setup" || st2.Purpose != "reset" {
		t.Fatalf("created setup tokens look wrong: st1=%+v st2=%+v", st1, st2)
	}

	// Duplicate token hash is ErrConflict.
	err := s.Do(t.Context(), func(tx *store.Tx) error {
		_, err := tx.CreateSetupToken(store.SetupToken{
			TokenHash: h1, Purpose: store.SetupPurposeSetup, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
		})
		return err
	})
	if !errors.Is(err, store.ErrConflict) {
		t.Errorf("duplicate setup token hash = %v, want ErrConflict", err)
	}

	// Expired token cannot be consumed at ExpiresAt.
	err = s.Do(t.Context(), func(tx *store.Tx) error {
		_, err := tx.ConsumeSetupToken(st3.ID, st3.ExpiresAt)
		return err
	})
	if !errors.Is(err, store.ErrNotFound) {
		t.Errorf("ConsumeSetupToken at expiry = %v, want ErrNotFound", err)
	}

	// Consume st1 once before expiry.
	do(t, s, func(tx *store.Tx) error {
		got, err := tx.SetupTokenByHash(h1)
		if err != nil {
			return err
		}
		if got.ID != st1.ID || !got.ConsumedAt.IsZero() {
			t.Errorf("SetupTokenByHash = %+v", got)
		}
		consumed, err := tx.ConsumeSetupToken(st1.ID, now.Add(5*time.Minute))
		if err != nil {
			return err
		}
		if !consumed.ConsumedAt.Equal(now.Add(5 * time.Minute)) {
			t.Errorf("ConsumedAt = %v, want %v", consumed.ConsumedAt, now.Add(5*time.Minute))
		}
		// Consuming again is ErrNotFound.
		if _, err := tx.ConsumeSetupToken(st1.ID, now.Add(6*time.Minute)); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("second ConsumeSetupToken = %v, want ErrNotFound", err)
		}
		// ConsumePendingSetupTokens consumes st2 and st3 (if unconsumed).
		n, err := tx.ConsumePendingSetupTokens(now.Add(6 * time.Minute))
		if err != nil {
			return err
		}
		if n != 2 {
			t.Errorf("ConsumePendingSetupTokens = %d, want 2", n)
		}
		// DeleteExpiredSetupTokens at now+45m deletes st3 (30m expiry) but keeps st1 & st2 (1h expiry).
		deleted, err := tx.DeleteExpiredSetupTokens(now.Add(45 * time.Minute))
		if err != nil {
			return err
		}
		if deleted != 1 {
			t.Errorf("DeleteExpiredSetupTokens = %d, want 1", deleted)
		}
		return nil
	})
}

func TestTouchDashboardSessionDoesNotTriggerWatch(t *testing.T) {
	s := open(t)
	var ds store.DashboardSession
	do(t, s, func(tx *store.Tx) (err error) {
		ds, err = tx.CreateDashboardSession(store.DashboardSession{
			TokenHash: hash32(91), CreatedAt: now, LastUsedAt: now,
			IdleUntil: now.Add(12 * time.Hour), ExpiresAt: now.Add(7 * 24 * time.Hour),
		})
		return err
	})

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	changed := s.Watch(ctx)

	do(t, s, func(tx *store.Tx) error {
		_, err := tx.TouchDashboardSession(ds.ID, now.Add(time.Minute), now.Add(12*time.Hour+time.Minute))
		return err
	})
	select {
	case <-changed:
		t.Fatal("TouchDashboardSession woke Watch; authenticated GETs would loop SSE invalidation")
	default:
	}

	// Other session mutations (e.g. revoke) still wake Watch.
	do(t, s, func(tx *store.Tx) error {
		_, err := tx.RevokeDashboardSession(ds.ID, now.Add(2*time.Minute))
		return err
	})
	select {
	case <-changed:
	default:
		t.Fatal("RevokeDashboardSession did not wake Watch")
	}
}
