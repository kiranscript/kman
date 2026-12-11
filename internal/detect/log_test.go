package detect_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/kiranscript/kman/internal/detect"
	"github.com/kiranscript/kman/internal/store"
)

// logRig is a rig whose engine logs to a buffer.
func logRig(t *testing.T, label func(*store.Tx, string) (string, error)) (*rig, *bytes.Buffer) {
	t.Helper()
	r := newRig(t)
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
		if len(groups) == 0 && a.Key == slog.TimeKey {
			return slog.Attr{}
		}
		return a
	}}))
	r.engine = detect.New(detect.Options{Store: r.store, Now: func() time.Time { return r.now }, Alerts: r.alerts, Log: log, KeyLabel: label})
	return r, &buf
}

// A leak that opens an incident shows in the terminal kman serve runs in.
func TestAnIncidentOpeningIsLogged(t *testing.T) {
	r, buf := logRig(t, nil)
	r.raise(det("abcd1234", "new_country", store.SeverityMedium))
	want := `level=WARN msg="incident opened" id=1 severity=medium rule=new_country key=app dashboard=/ui/incidents/1` + "\n"
	if buf.String() != want {
		t.Errorf("log = %q, want %q", buf.String(), want)
	}
}

func TestACriticalIncidentIsLoggedAsAnError(t *testing.T) {
	r, buf := logRig(t, nil)
	d := det("cafe0001", "canary", store.SeverityCritical)
	d.Silent = true // a canary alerts by its own path, and is still logged
	r.raise(d)
	want := `level=ERROR msg="incident opened" id=1 severity=critical rule=canary key=decoy dashboard=/ui/incidents/1` + "\n"
	if buf.String() != want {
		t.Errorf("log = %q, want %q", buf.String(), want)
	}
}

func TestAnEscalationIsLoggedAndARepeatIsNot(t *testing.T) {
	r, buf := logRig(t, nil)
	r.raise(det("abcd1234", "new_country", store.SeverityMedium))
	r.now = t0.Add(time.Minute)
	r.raise(det("abcd1234", "new_country", store.SeverityMedium)) // a repeat
	r.now = t0.Add(2 * time.Minute)
	r.raise(det("abcd1234", "new_network", store.SeverityHigh)) // a new rule, higher
	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("log = %q, want a line for the opening and one for the escalation", buf.String())
	}
	want := `level=WARN msg="incident escalated" id=1 severity=high rule=new_network key=app dashboard=/ui/incidents/1`
	if lines[1] != want {
		t.Errorf("second line = %q, want %q", lines[1], want)
	}
}

// Nothing is said of an incident the store never kept.
func TestARolledBackIncidentIsNotLogged(t *testing.T) {
	r, buf := logRig(t, nil)
	err := r.store.Do(context.Background(), func(tx *store.Tx) error {
		if _, err := r.engine.Raise(tx, det("abcd1234", "new_country", store.SeverityHigh)); err != nil {
			return err
		}
		return errors.New("the batch failed")
	})
	if err == nil {
		t.Fatal("the transaction should have failed")
	}
	if buf.Len() != 0 {
		t.Errorf("log = %q, want nothing for a rolled-back incident", buf.String())
	}
}

// A request that is new in several ways at once is one line, for the worst.
func TestAGroupOfDetectionsIsOneLine(t *testing.T) {
	r, buf := logRig(t, nil)
	err := r.store.Do(context.Background(), func(tx *store.Tx) error {
		_, err := r.engine.RaiseGroup(tx, []detect.Detection{det("abcd1234", "new_asn", store.SeverityHigh), det("abcd1234", "new_country", store.SeverityMedium)})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	want := `level=WARN msg="incident opened" id=1 severity=high rule=new_asn key=app dashboard=/ui/incidents/1` + "\n"
	if buf.String() != want {
		t.Errorf("log = %q, want %q", buf.String(), want)
	}
}

// The composition root says what a key is called, as the screens do.
func TestTheLogNamesAKeyBythePersonsLabel(t *testing.T) {
	r, buf := logRig(t, func(_ *store.Tx, id string) (string, error) { return "planted in CI (" + id + ")", nil })
	r.raise(det("abcd1234", "new_country", store.SeverityLow))
	if !strings.Contains(buf.String(), `key="planted in CI (abcd1234)"`) {
		t.Errorf("log = %q", buf.String())
	}
}
