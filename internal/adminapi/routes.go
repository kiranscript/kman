package adminapi

import (
	"context"
	"net/http"
	"reflect"

	"github.com/kiranscript/kman/internal/admin"
)

// Service is what the API serves: every admin command, and the token check
// that names each request's actor. *admin.Service implements it.
type Service interface {
	admin.API
	Authenticate(ctx context.Context, secret string) (string, error)
}

// Prefix is where the API is mounted.
const Prefix = "/admin/v1"

// route is one operation of the API. The handler and the OpenAPI document
// are both built from the routes, so they cannot drift apart.
type route struct {
	method, path string // path under Prefix, with {name} parameters
	id, summary  string // the OpenAPI operationId and summary
	status       int    // the status of a success
	req, resp    reflect.Type
	// call runs the operation with the bound request, a pointer to a req.
	call func(ctx context.Context, svc Service, req any) (any, error)
	// download, instead of call, is set for a route that answers with a file
	// rather than JSON: a backup.
	download func(ctx context.Context, svc Service) (admin.Download, error)
	// stream, instead of call, is set for a route that answers with a stream of
	// server-sent events that lasts until the client leaves.
	stream func(ctx context.Context, svc Service, req any) (admin.EventStream, error)
}

// op is a route whose command takes a request.
func op[Req, Resp any](method, path, id, summary string, status int, fn func(Service, context.Context, Req) (Resp, error)) route {
	return route{
		method: method, path: path, id: id, summary: summary, status: status,
		req: reflect.TypeFor[Req](), resp: reflect.TypeFor[Resp](),
		call: func(ctx context.Context, svc Service, req any) (any, error) { return fn(svc, ctx, *req.(*Req)) },
	}
}

// op0 is a route whose command takes no request.
func op0[Resp any](method, path, id, summary string, fn func(Service, context.Context) (Resp, error)) route {
	return route{
		method: method, path: path, id: id, summary: summary, status: http.StatusOK,
		resp: reflect.TypeFor[Resp](),
		call: func(ctx context.Context, svc Service, _ any) (any, error) { return fn(svc, ctx) },
	}
}

// opStream is a route whose command takes a request and opens a live stream of
// events, sent as server-sent events.
func opStream[Req any](method, path, id, summary string, fn func(Service, context.Context, Req) (admin.EventStream, error)) route {
	return route{
		method: method, path: path, id: id, summary: summary, status: http.StatusOK,
		req: reflect.TypeFor[Req](), resp: reflect.TypeFor[admin.Event](),
		stream: func(ctx context.Context, svc Service, req any) (admin.EventStream, error) {
			return fn(svc, ctx, *req.(*Req))
		},
	}
}

// opDownload is a route that takes no request and answers with a file.
func opDownload(method, path, id, summary string, fn func(Service, context.Context) (admin.Download, error)) route {
	return route{
		method: method, path: path, id: id, summary: summary, status: http.StatusOK,
		download: func(ctx context.Context, svc Service) (admin.Download, error) { return fn(svc, ctx) },
	}
}

// routes is the whole API. A new admin command adds its route here, and
// then regenerates the committed OpenAPI document.
var routes = []route{
	op0("GET", "/whoami", "whoami", "Name the admin token this request is made with", Service.Whoami),
	op("POST", "/dashboard/login-links", "createDashboardLoginLink", "Mint a single-use dashboard sign-in link, valid for 60 seconds; audited", http.StatusCreated, Service.CreateDashboardLoginLink),

	op0("GET", "/admin-tokens", "listAdminTokens", "List every admin token, live or revoked", Service.ListAdminTokens),
	op("POST", "/admin-tokens", "createAdminToken", "Create a named admin token; its secret is returned only this once", http.StatusCreated, Service.CreateAdminToken),
	op("POST", "/admin-tokens/{name}/rotate", "rotateAdminToken", "Give an admin token a new secret; the old one stops working at once", http.StatusOK, Service.RotateAdminToken),
	op("POST", "/admin-tokens/{name}/revoke", "revokeAdminToken", "Revoke an admin token; the install's last live token cannot be revoked", http.StatusOK, Service.RevokeAdminToken),

	op0("GET", "/settings", "getSettings", "Read the install's settings", Service.Settings),
	op("PATCH", "/settings", "updateSettings", "Change some settings; each change is audited", http.StatusOK, Service.UpdateSettings),

	opDownload("POST", "/backup", "createBackup", "Download a consistent copy of the database, made while kman runs; it holds ciphertext only, so it opens only with the master key", Service.Backup),
	op("POST", "/prune", "pruneData", "Delete events, hourly usage and delivered alerts older than a date, and with audit_log the audit log's entries too; the prune is audited", http.StatusOK, Service.Prune),
	op0("GET", "/update", "getUpdateStatus", "Say whether a newer kman release is known; only an install with update_check on ever asks", Service.UpdateStatus),
	op("GET", "/audit", "listAudit", "Read a page of the audit log, oldest entry first, narrowed by actor or action", http.StatusOK, Service.Audit),
	op0("GET", "/audit/names", "listAuditNames", "List every actor and action the audit log holds", Service.AuditNames),

	op("GET", "/prices", "listPrices", "List the built-in price table, how old it is, and the price overrides", http.StatusOK, Service.ListPrices),
	op0("GET", "/prices/status", "getPriceDataStatus", "Say how old the built-in price table is, and whether to upgrade", Service.PriceDataStatus),
	op("PUT", "/price-overrides", "setPriceOverride", "Set a price override, install-wide or on one upstream; it wins over the built-in entries until removed", http.StatusOK, Service.SetPriceOverride),
	op("DELETE", "/price-overrides", "removePriceOverride", "Remove a price override", http.StatusOK, Service.RemovePriceOverride),
	op("POST", "/price-overrides/import", "importPriceOverrides", "Set many price overrides, all or none", http.StatusOK, Service.ImportPriceOverrides),

	op0("GET", "/presets", "listPresets", "List the presets an upstream can be added from", Service.ListPresets),
	op0("GET", "/upstreams", "listUpstreams", "List every upstream with its credentials, never their secrets", Service.ListUpstreams),
	op("POST", "/upstreams", "addUpstream", "Add an upstream, copying a preset or built from the settings", http.StatusCreated, Service.AddUpstream),
	op("GET", "/upstreams/{ref}", "getUpstream", "Read one upstream, by name or id", http.StatusOK, Service.GetUpstream),
	op("PATCH", "/upstreams/{ref}", "updateUpstream", "Change some of an upstream's settings", http.StatusOK, Service.UpdateUpstream),
	op("DELETE", "/upstreams/{ref}", "removeUpstream", "Delete an upstream, its credentials and its price overrides; refused while a virtual key that is not revoked depends on one", http.StatusOK, Service.RemoveUpstream),
	op("GET", "/upstreams/{ref}/sync", "planUpstreamSync", "Show how an upstream differs from a newer version of its preset, changing nothing", http.StatusOK, Service.PlanUpstreamSync),
	op("POST", "/upstreams/{ref}/sync", "syncUpstream", "Apply a sync plan; refused if the upstream or the preset has moved since", http.StatusOK, Service.SyncUpstream),

	op("POST", "/credentials", "addCredential", "Seal a secret as a credential on an upstream; it is never shown again", http.StatusCreated, Service.AddCredential),
	op("PATCH", "/credentials/{ref}", "updateCredential", "Rename a credential or replace its secret", http.StatusOK, Service.UpdateCredential),
	op("DELETE", "/credentials/{ref}", "removeCredential", "Delete a credential and wipe its secret; refused while a virtual key that is not revoked depends on it", http.StatusOK, Service.RemoveCredential),
	op("POST", "/credentials/{ref}/compromise", "compromiseCredential", "Replace a leaked credential's secret and rotate every virtual key on it, with no grace, in one step; the new key secrets are returned only this once", http.StatusOK, Service.CompromiseCredential),

	op0("GET", "/channels", "listChannels", "List the alert channels, with what each one's outbox holds, never their addresses", Service.ListChannels),
	op("POST", "/channels", "addChannel", "Add a Slack or signed-webhook alert channel; a webhook's signing secret is returned only this once", http.StatusCreated, Service.AddChannel),
	op("POST", "/channels/{ref}/test", "testChannel", "Send a test alert to a channel now and say whether it arrived", http.StatusOK, Service.TestChannel),
	op("DELETE", "/channels/{ref}", "removeChannel", "Tell an alert channel it is being removed, remove it and give up the alerts still waiting for it", http.StatusOK, Service.RemoveChannel),

	op("GET", "/keys", "listKeys", "List every virtual key, or the one with a name, never their secrets", http.StatusOK, Service.ListKeys),
	op("POST", "/keys", "createKey", "Create a virtual key on an upstream; its secret is returned only this once", http.StatusCreated, Service.CreateKey),
	op("GET", "/keys/{id}", "getKey", "Read one virtual key, by key id", http.StatusOK, Service.GetKey),
	op("PATCH", "/keys/{id}", "updateKey", "Change a virtual key's name, note, tags, expiry or policy", http.StatusOK, Service.UpdateKey),
	op("POST", "/keys/{id}/disable", "disableKey", "Stop a virtual key from the next request until it is enabled again", http.StatusOK, Service.DisableKey),
	op("POST", "/keys/{id}/enable", "enableKey", "Let a disabled virtual key work again; a revoked key cannot be enabled", http.StatusOK, Service.EnableKey),
	op("POST", "/keys/{id}/revoke", "revokeKey", "End a virtual key for good, from the next request; it cannot be undone", http.StatusOK, Service.RevokeKey),
	op("GET", "/keys/{id}/places", "listKeyPlaces", "List where a virtual key has been used from: each country, AS and network, and each client (the User-Agent reduced to a product and major version) that used it, with when it was first and last seen and how many requests were forwarded and refused", http.StatusOK, Service.Places),
	op("GET", "/keys/{id}/clients", "getKeyClients", "List the client addresses a virtual key was used from, grouped, from the events kept; refused unless the expose_client_addresses setting is on", http.StatusOK, Service.KeyClients),
	op("GET", "/keys/{id}/callers", "listKeyCallers", "List who called a virtual key in the last 7 days, from the events kept: each client, country and AS, with how many requests were forwarded and refused and which known sources name it. A client address is left out unless the expose_client_addresses setting is on", http.StatusOK, Service.KeyCallers),
	op("POST", "/keys/{id}/policy-preview", "previewKeyPolicy", "Say which of the requests a virtual key was forwarded in the last 7 days a policy would refuse and its own does not; changes nothing", http.StatusOK, Service.PreviewKeyPolicy),
	op("GET", "/keys/{id}/rotations", "listKeyRotations", "List a virtual key's rotations from the audit log, newest first: who rotated it, the grace period, and when each old secret stopped working", http.StatusOK, Service.KeyRotations),
	op("POST", "/keys/{id}/rotate", "rotateKey", "Replace a virtual key's secret and keep the key; the new secret is returned only this once", http.StatusOK, Service.RotateKey),

	op0("GET", "/canaries", "listCanaries", "List every canary, with where it was planted, whether it has fired and when it last did, and where its last use came from; the address is left out unless the expose_client_addresses setting is on", Service.ListCanaries),
	op("POST", "/canaries", "createCanary", "Make a canary: a key in the standard format with no credential, which forwards nothing and raises a critical alert when used. Its secret and the snippet to plant are returned only this once", http.StatusCreated, Service.CreateCanary),
	op("GET", "/canaries/{id}", "getCanary", "Read one canary, by key id", http.StatusOK, Service.GetCanary),
	op("PATCH", "/canaries/{id}", "updateCanary", "Change where a canary was planted, its tags and its ignore list", http.StatusOK, Service.UpdateCanary),
	op("POST", "/canaries/{id}/reset", "resetCanary", "Arm a fired canary again, so its next use alerts; what it recorded stays", http.StatusOK, Service.ResetCanary),

	op("GET", "/incidents", "listIncidents", "List incidents, newest first: the open case for each key whose rules fired, with its state, severity, rules and how many detections it has; filtered by open, and key, and paged", http.StatusOK, Service.ListIncidents),
	op("GET", "/incidents/{id}", "getIncident", "Read one incident with its detections and the actions taken on it, which are its timeline, and the places it saw that this was me could add as known sources. A client address or network in the evidence is left out unless the expose_client_addresses setting is on", http.StatusOK, Service.GetIncident),
	op("POST", "/incidents/{id}/acknowledge", "acknowledgeIncident", "Acknowledge an incident: its repeats stop alerting, and an escalation still alerts", http.StatusOK, Service.AckIncident),
	op("POST", "/incidents/{id}/resolve", "resolveIncident", "Resolve an incident as confirmed (the default) or false_positive", http.StatusOK, Service.ResolveIncident),
	op("POST", "/incidents/{id}/this-was-me", "thisWasMe", "Resolve an incident as a false positive and, if asked, add the places it saw as known sources, for its key or for every key. Never for a canary", http.StatusOK, Service.ThisWasMe),
	op("GET", "/known-sources", "listKnownSources", "List the known sources: labelled networks, countries, ASNs and clients the operator says are legitimate, for every key or one. They never silence a canary", http.StatusOK, Service.ListKnownSources),
	op("POST", "/known-sources", "addKnownSource", "Add a known source: a labelled CIDR, country, ASN or client, for every key or one", http.StatusCreated, Service.AddKnownSource),
	op("DELETE", "/known-sources/{id}", "removeKnownSource", "Remove a known source", http.StatusOK, Service.RemoveKnownSource),

	op("GET", "/events", "listEvents", "List stored events, newest first: which key, from where, by what client, what operation, the status and any refusal code, never content; filtered by key, kind, refusal code and time, and paged. A client address is left out unless the expose_client_addresses setting is on", http.StatusOK, Service.Events),
	opStream("GET", "/events/stream", "streamEvents", "Follow new events as they happen, as server-sent events, with the filters of the list. A client that cannot keep up loses events and is told how many", Service.StreamEvents),

	op0("GET", "/exposure", "getExposure", "List the keys that work now and would be easy to abuse: open to every address, never expiring, or unused for 30 days, each with the command that fixes it", Service.Exposure),
	op("GET", "/usage", "getUsage", "Aggregated spend and request counts by day or hour, install-wide or for one virtual key, backed by usage_hourly and spend_daily", http.StatusOK, Service.Usage),
}

// docPath serves the OpenAPI document. It needs no token.
const docPath = "/openapi.json"
