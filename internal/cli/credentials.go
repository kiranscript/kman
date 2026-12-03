package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// CredentialsFile is the file in the config directory that holds the admin
// URL and token the CLI uses: written by kman init and kman login, removed
// by kman logout.
const CredentialsFile = "credentials.json"

// The environment variables that override the credentials file.
const (
	TokenEnv = "KMAN_ADMIN_TOKEN"
	URLEnv   = "KMAN_ADMIN_URL"
)

// DefaultAdminURL is where kman init puts the admin listener.
const DefaultAdminURL = "http://127.0.0.1:8081"

// credentials is the credentials file.
type credentials struct {
	AdminURL string `json:"admin_url"`
	Token    string `json:"token"`
	// Demo marks the install of kman demo. Commands that reach it say so, and
	// take nothing from KMAN_ADMIN_URL or KMAN_ADMIN_TOKEN: the dashboard of the
	// demo shows commands that name it by --config-dir, and one run in a shell
	// that holds a real install's settings must still reach the demo.
	Demo bool `json:"demo,omitempty"`
}

// SaveCredentials writes the credentials file at path, 0600, replacing any
// earlier one in one step.
func SaveCredentials(path, adminURL, token string) error {
	return saveCredentials(path, credentials{AdminURL: adminURL, Token: token})
}

// SaveDemoCredentials writes the credentials file of kman demo's install.
func SaveDemoCredentials(path, adminURL, token string) error {
	return saveCredentials(path, credentials{AdminURL: adminURL, Token: token, Demo: true})
}

func saveCredentials(path string, c credentials) error {
	raw, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	// CreateTemp makes the file 0600.
	tmp, err := os.CreateTemp(filepath.Dir(path), ".credentials-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // fails harmlessly once renamed
	_, err = tmp.Write(append(raw, '\n'))
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// login is where the CLI's admin URL and token come from.
type login struct {
	url, token string
	path       string // the credentials file
	tokenFrom  string // the credentials file's path, or TokenEnv
	demo       bool   // the file is kman demo's
}

func (c *call) credentialsPath() (string, error) {
	if c.configDir == "" {
		return "", errors.New("no config directory: pass --config-dir")
	}
	return filepath.Join(c.configDir, CredentialsFile), nil
}

// login reads the credentials file, with KMAN_ADMIN_URL and
// KMAN_ADMIN_TOKEN overriding what it holds. No token is an error.
func (c *call) login() (login, error) {
	l, err := c.loginOrNone()
	if err != nil {
		return login{}, err
	}
	if l.token == "" && c.notInitialised() {
		return login{}, fmt.Errorf("kman is not initialised: there is no install in %s. Next: kman init to set it up here, or kman login --admin-url <url> to use a kman elsewhere", c.configDir)
	}
	if l.token == "" {
		return login{}, fmt.Errorf("no admin token: run kman login --admin-url <url>, or set %s", TokenEnv)
	}
	return l, nil
}

// notInitialised reports that nothing says where kman is: no install on this
// machine and no admin URL in the environment. With no token as well, kman
// init is the likely next step, and kman login the other one.
func (c *call) notInitialised() bool {
	return c.env.Getenv(URLEnv) == "" && (c.env.Initialised == nil || !c.env.Initialised())
}

// loginOrNone is login, but with no token as an empty one.
func (c *call) loginOrNone() (login, error) {
	path, err := c.credentialsPath()
	if err != nil {
		return login{}, err
	}
	l := login{path: path}
	raw, err := os.ReadFile(path)
	switch {
	case err == nil:
		var cr credentials
		if err := json.Unmarshal(raw, &cr); err != nil {
			return login{}, fmt.Errorf("%s: %v; run kman login again", path, err)
		}
		l.url, l.token, l.tokenFrom, l.demo = cr.AdminURL, cr.Token, path, cr.Demo
	case !errors.Is(err, os.ErrNotExist):
		return login{}, err
	}
	if l.demo {
		return l, nil
	}
	if u := c.env.Getenv(URLEnv); u != "" {
		l.url = u
	}
	if l.url == "" {
		l.url = DefaultAdminURL
	}
	if t := strings.TrimSpace(c.env.Getenv(TokenEnv)); t != "" {
		l.token, l.tokenFrom = t, TokenEnv
	}
	return l, nil
}
