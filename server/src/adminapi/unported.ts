// The operations of the admin API that only the Go build serves yet, by their OpenAPI ids. Whoever ports one takes it out
// here and adds its route: a test fails for an operation that is in both places, or in neither. When this is empty, the
// file goes, and the whole document is compared.
export const unported: readonly string[] = [
  // #309: containing and rotating keys
  "disableKey", // POST /keys/{id}/disable
  "enableKey", // POST /keys/{id}/enable
  "revokeKey", // POST /keys/{id}/revoke
  "rotateKey", // POST /keys/{id}/rotate
  "listKeyRotations", // GET /keys/{id}/rotations
  "compromiseCredential", // POST /credentials/{ref}/compromise

  // #311: prices
  "listPrices", // GET /prices
  "getPriceDataStatus", // GET /prices/status
  "setPriceOverride", // PUT /price-overrides
  "removePriceOverride", // DELETE /price-overrides
  "importPriceOverrides", // POST /price-overrides/import

  // #312: what keys did
  "listEvents", // GET /events
  "streamEvents", // GET /events/stream
  "listKeyPlaces", // GET /keys/{id}/places
  "getKeyClients", // GET /keys/{id}/clients
  "listKeyCallers", // GET /keys/{id}/callers
  "previewKeyPolicy", // POST /keys/{id}/policy-preview
  "getUsage", // GET /usage

  // #313: alert channels
  "listChannels", // GET /channels
  "addChannel", // POST /channels
  "testChannel", // POST /channels/{ref}/test
  "removeChannel", // DELETE /channels/{ref}

  // #314: canaries and incidents
  "listCanaries", // GET /canaries
  "createCanary", // POST /canaries
  "getCanary", // GET /canaries/{id}
  "updateCanary", // PATCH /canaries/{id}
  "resetCanary", // POST /canaries/{id}/reset
  "listIncidents", // GET /incidents
  "getIncident", // GET /incidents/{id}
  "acknowledgeIncident", // POST /incidents/{id}/acknowledge
  "resolveIncident", // POST /incidents/{id}/resolve

  // #315: known sources and exposure
  "thisWasMe", // POST /incidents/{id}/this-was-me
  "listKnownSources", // GET /known-sources
  "addKnownSource", // POST /known-sources
  "removeKnownSource", // DELETE /known-sources/{id}
  "getExposure", // GET /exposure

  // #317: backups, pruning and updates
  "createBackup", // POST /backup
  "pruneData", // POST /prune
  "getUpdateStatus", // GET /update
];
