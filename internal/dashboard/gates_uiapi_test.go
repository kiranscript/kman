package dashboard

import (
	"context"

	"github.com/kiranscript/kman/internal/admin"
)

func init() {
	allowedCommands = append(allowedCommands,
		"AuthStatus",
		"ChangeOperatorPassword",
		"CheckBrowserSession",
		"CheckSetupToken",
		"CompleteSetup",
		"CreateDemoSession",
		"ListBrowserSessions",
		"LoginWithPassword",
		"LogoutBrowserSession",
		"PeekBrowserSession",
		"RevokeAllBrowserSessions",
		"RevokeBrowserSession",
		"StepUpWithPassword",
	)
}

func (a readsOnly) CompleteSetup(context.Context, string, string, string, string) (admin.CreatedBrowserSession, error) {
	a.t.Error("read request tried to complete setup")
	return admin.CreatedBrowserSession{}, nil
}

func (a readsOnly) LoginWithPassword(context.Context, string, bool, string, string) (admin.CreatedBrowserSession, error) {
	a.t.Error("read request tried to log in")
	return admin.CreatedBrowserSession{}, nil
}

func (a readsOnly) CreateDemoSession(context.Context, string, string) (admin.CreatedBrowserSession, error) {
	a.t.Error("read request tried to start demo session")
	return admin.CreatedBrowserSession{}, nil
}

func (a readsOnly) LogoutBrowserSession(context.Context, admin.BrowserSession) error {
	a.t.Error("read request tried to log out")
	return nil
}

func (a readsOnly) RevokeBrowserSession(context.Context, string) (admin.BrowserSession, error) {
	a.t.Error("read request tried to revoke a browser session")
	return admin.BrowserSession{}, nil
}

func (a readsOnly) RevokeAllBrowserSessions(context.Context) (int, error) {
	a.t.Error("read request tried to revoke all browser sessions")
	return 0, nil
}

func (a readsOnly) StepUpWithPassword(context.Context, admin.BrowserSession, string) (admin.BrowserSession, error) {
	a.t.Error("read request tried to step up")
	return admin.BrowserSession{}, nil
}

func (a readsOnly) ChangeOperatorPassword(context.Context, admin.BrowserSession, string, string) error {
	a.t.Error("read request tried to change operator password")
	return nil
}
