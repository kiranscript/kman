package admin_test

import (
	"context"
	"testing"

	"github.com/kiranscript/kman/internal/admin"
)

func TestACallerHearsThatTheInstallChanged(t *testing.T) {
	in := newInstall(t)
	if _, err := in.svc.WatchChanges(t.Context()); err == nil {
		t.Error("watching needs a caller")
	}
	ctx, cancel := context.WithCancel(as("owner"))
	defer cancel()
	changed, err := in.svc.WatchChanges(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := in.svc.CreateAdminToken(ctx, admin.CreateAdminTokenRequest{Name: "second"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-changed:
	default:
		t.Error("a command was not heard")
	}
}
