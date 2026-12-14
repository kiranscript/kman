package dashboard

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
