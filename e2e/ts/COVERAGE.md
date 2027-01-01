# What the TypeScript end-to-end suite covers

Every test of the Go suite (`e2e/*_test.go`) and its counterpart here. The Go tests stay until #326, and until then a change to one is made to both. A group is a file: `spend` is `spend.test.ts`.

## Moved

| Go test | Group | Test |
|---|---|---|
| **adminapi_helper_test.go** | | |
| TestAdminAPIHelperAuthAndTransport | harness | the admin client signs in with a token, and is refused without a good one; the admin client works over a Unix socket |
| **serve_test.go** | | |
| TestServeBindsBothListenersToLoopback | serve | both listeners bind to loopback |
| TestServeShutsDownGracefullyOnSignal | serve | SIGINT shuts kman down cleanly; SIGTERM shuts kman down cleanly |
| **refuse_test.go** | | |
| TestServeRefusesAMasterKeyInsideTheDataDirectory | refuse | a master key inside the data directory is refused |
| TestServeRefusesAMasterKeyReachedThroughASymlinkIntoTheDataDirectory | refuse | a master key reached through a symlink into the data directory is refused |
| TestServeRefusesAKeyFileFromTheEnvironmentInsideTheDataDirectory | refuse | a key file from the environment inside the data directory is refused |
| TestServeStartsWithTheKeyInTheDataDirectoryWhenAllowed | refuse | a key in the data directory starts, with a warning, when it is allowed |
| TestServeNeverInitialisesAnEmptyDataDirectory | refuse | a data directory that is missing / empty is never initialised |
| TestServeRefusesPlainHTTPOnAPublicAdminAddress | refuse | plain HTTP on the public admin address … is refused (4 addresses) |
| TestServeAllowsPlainHTTPOnAPublicAdminAddressWhenEnabled | refuse | plain HTTP on a public admin address is served when it is enabled |
| TestServeTerminatesTLSOnAPublicAdminAddress | refuse | TLS is served on both listeners, on a public admin address |
| TestServeBindsAdminToAPrivateUnixSocket | refuse | the admin listener binds to a private Unix socket |
| **gateway_test.go** | | |
| TestARequestThroughKmanReachesTheUpstreamWithTheCredential | gateway | a request reaches the upstream with the credential |
| TestAStreamPassesThroughTheRealBinary | gateway | a stream passes through |
| TestABadChecksumNeverReachesTheUpstream | gateway | a key with a bad checksum, or none, never reaches the upstream |
| TestAKeyStillWorksAfterARestart | gateway | a key still works after a restart |
| TestABodyOverTheLimitIsRefusedByTheRealBinary | gateway | a body over the limit is refused |
| TestARedirectOffTheUpstreamIsBlocked | gateway | a redirect off the upstream is blocked |
| TestAnUpstreamThatIsDownIsA502AndLeaksNothing | gateway | an upstream that is down is a 502, which the log says and which leaks nothing |
| TestTheProxyInTheEnvironmentIsNotUsed | gateway | a proxy in the environment is not used |
| TestAMeteredResponsePassesThroughTheRealBinaryUnchanged | gateway | a metered response passes through unchanged: … (5 transcripts) |
| **key_test.go** | | |
| TestPlainKmanOpensRunningDashboardWithoutRebinding | key | plain kman, with one running, prints the dashboard's address and binds nothing |
| TestAKeySurvivesARestartAndItsSecretIsShownOnce | key | a key survives a restart, and its secret is shown once |
| **lifecycle_test.go** | | |
| TestDisablingAndRevokingAKeyStopTheNextRequest | lifecycle | disabling and revoking a key stop the next request |
| TestAnExpiredKeyStopsTheNextRequest | lifecycle | an expired key stops the next request |
| TestNoKeyMayBeCreatedOrExtendedPastTheMaximumLifetime | lifecycle | no key may be created or extended past the maximum lifetime |
| **rotation_test.go** | | |
| TestRotatingWithAGraceKeepsBothSecretsForTheGraceAndThenOnlyTheNewOne | rotation | rotating with a grace keeps both secrets for the grace, and then only the new one |
| TestRotatingWithNoGraceStopsTheOldSecretAtTheNextRequest | rotation | rotating with no grace stops the old secret at the next request |
| TestRegression_F4_RotationKeepsTheKeyItsSpendAndItsPolicy | rotation | regression F4: rotation keeps the key, its spend and its policy |
| TestACredentialCompromiseRotatesEveryKeyOnTheCredential | rotation | a credential compromise rotates every key on the credential |
| **policy_test.go** | | |
| TestAKeysPathAllowlistAndRateLimitHoldThroughTheRealBinary | policy | a key's path allowlist and rate limit hold |
| TestAModelAllowlistHoldsThroughTheRealBinary | policy | a model allowlist holds |
| TestAnAddressSendingInvalidKeysIsThrottledThroughTheRealBinary | policy | an address that keeps sending invalid keys is throttled |
| **geoip_test.go** | | |
| TestAKeyLockedToNetworksFailsFromAnywhereElseThroughTheRealBinary | geoip | a key locked to networks fails from anywhere else |
| TestAKeyLockedToCountriesFailsFromAnywhereElseThroughTheRealBinary | geoip | a key locked to countries fails from anywhere else |
| TestACountryLockIsRefusedAtConfigurationTimeWithNoDatabase | geoip | with no database, a country lock is refused where it is set, with what to do |
| TestKmanWillNotStartWithCountryLockedKeysAndNoDatabase | geoip | kman will not start with a country-locked key and no database |
| TestKmanWillNotStartWithAGeoIPDatabaseThatIsNotThere | geoip | kman will not start with a GeoIP database that is not there |
| TestGeoIPUpdateGoesWhereItIsToldAndNoWhereElse | geoip | a GeoIP update goes where it is told, and only when it is told |
| TestKeyPlacesSaysWhereAKeyWasUsedFromThroughTheRealBinary | geoip | a key's places say where it was used from, forwarded and refused |
| **upstream_test.go** | | |
| TestAnUpstreamFromAPresetSurvivesARestart | upstream | an upstream from a preset survives a restart |
| TestACredentialReachesNoOutputOfTheRealBinary | upstream | a credential reaches no output, log or file in the clear |
| TestServeRefusesACredentialThatDoesNotDecrypt | upstream | kman will not start with a credential that does not decrypt |
| **price_test.go** | | |
| TestAPriceOverrideSurvivesARestartAndIsAudited | price | a price override survives a restart and is audited |
| **admin_test.go** (its price tests) | | |
| TestPriceListShowsTheEmbeddedTableAndItsAge | price | the price list shows the built-in table and its age |
| TestPriceCommandsMakeNoOutboundCall | price | reading prices makes no outbound call |
| **spend_test.go** | | |
| TestSpendIsMeteredAndShownBesideTheCaps | spend | spend is metered, and shown beside the caps |
| TestSpendSurvivesARestart | spend | spend survives a restart |
| TestRegression_F1_ANoModelRequestIsRefusedOnACappedKey | spend | regression F1: a request with no model is refused on a capped key |
| TestAnUnpricedModelIsRefusedWithTheCommandToPriceIt | spend | a model with no price is refused, with how to price it |
| TestRegression_F2_UpstreamErrorsDoNotChargeACap | spend | regression F2: a flood of upstream errors does not use up a cap |
| TestASuccessWithNoUsageIsChargedAsAnEstimateAndRunsDownTheCap | spend | a success with no usage is charged as an estimate, and runs down the cap |
| TestAStreamKilledMidwayCutsTheAppAndChargesTheReservation | spend | a stream killed midway cuts the app off and charges the reservation |
| **sdk_test.go** | | |
| TestOfficialSDKsWorkThroughKman | sdk | the python / node SDK works: … (10 scenarios each) |
| **sdkdocs_test.go** | | |
| TestTheSDKDocSnippetsRunThroughKman | sdk | the documented snippet runs: … (5 snippets) |
| TestTheSDKDocIsCurrent | docs | the SDK page is current |
| **install_test.go** | | |
| TestInstallVerifiesTheChecksumsSignatureWithCosignAgainstTheTagIdentity | install | cosign verifies the checksums' signature against the tag's identity |
| TestInstallVerifiesTheArchiveAttestationWithGhWhenCosignIsAbsent | install | gh verifies the archive's attestation when there is no cosign |
| TestInstallRefusesAnArchiveWhoseChecksumDiffers | install | an archive whose checksum differs is refused |
| TestInstallRefusesAnArchiveMissingFromChecksums | install | an archive the checksums don't list is refused |
| TestInstallRefusesWhenTheSignatureDoesNotVerify | install | a signature that does not verify is refused, and no other verifier is asked |
| TestInstallWarnsLoudlyWithoutAVerifier | install | with no verifier, or a gh too old to be one, it installs with a loud warning |
| TestInstallFailsClosedWithoutAVerifierWhenASignatureIsRequired | install | with no verifier, it refuses when a signature is required |
| TestInstallRefusesATagThatIsNotAVersion | install | a tag that is not a version is refused |
| **install_ps1_test.go** | | |
| TestInstallPs1… (the eight above) | install_ps1 | the eight above, of install.ps1 |
| TestInstallPs1SupportsArchOverrideAndArm64 | install_ps1 | KMAN_ARCH picks the arm64 archive |
| TestInstallPs1DefaultsInstallDirToLocalAppDataPrograms | install_ps1 | it installs to Programs\kman in LOCALAPPDATA by default |
| TestInstallPs1UpdatesUserPathIdempotently | install_ps1 | it adds its folder to the user's PATH once |
| TestInstallPs1PinsExactWorkflowIdentityAndHardening | install_ps1 | the script pins the workflow's exact identity, and keeps its safeguards |
| TestInstallPs1WorksWhenEvaluatedViaInvokeExpression | install_ps1 | it works evaluated by Invoke-Expression, as the quickstart runs it |
| **init_test.go** | | |
| TestRemovedOperationalCommandsAreRejected | init | the commands that moved to the dashboard are refused as unknown |
| TestPlainKmanAutoInitializesWithoutCredentialsFile | init | plain kman sets up a fresh install, with no credentials file |
| TestAutoInitInAContainerWithNoKeySourceRefusesAndPrintsDockerSteps | init | in a container with no key source, kman refuses, says the Docker steps and writes nothing |
| TestEachExternalKeySourceAutoInitsAndServes | init | kman serve sets itself up with …, and makes no key of its own (3 key sources) |
| TestAutoInitRefusesDataDirectoryHoldingMasterKey | init | a data directory that holds the master key is refused at setup |
| TestServeRefusesAnotherMasterKey | init | another master key than the install's is refused |
| **launcher_test.go** | | |
| TestBinaryPlainKmanFreshAutoInitAndAlreadyRunning | launcher | plain kman sets itself up, and a second one opens the first's dashboard |
| TestBinaryServeAutoInitEnvAndV031Upgrade | launcher | kman serve sets itself up with KMAN_MASTER_KEY, and asks for the dashboard's setup; an install from v0.3.1 gets a setup link and keeps its keys |
| TestBinaryResetPasswordConcurrentAndStopped | launcher | reset-password works while kman runs, ending old sessions, and while it is stopped |
| TestBinaryServiceLifecycleWithMockSystemctl | launcher | kman service installs, runs and removes a user service (on macOS too) |
| **demo_test.go** | | |
| TestDemoRefusesARealConfig | demo | the demo refuses a real install, and leaves it as it was |
| TestDemoRunsBesideAnInstallAndNeverTouchesIt | demo | the demo runs beside an install and never touches it |
| TestDemoIsDeletedWhenTheTerminalCloses | demo | the demo ends and deletes itself on SIGHUP / SIGTERM, as when its terminal closes |
| **quickstart_test.go** | | |
| TestTheQuickstartRunsAsWritten | quickstart | the quickstart runs as written; the quickstart's lines install kman and open its dashboard |
| **docs_test.go** | | |
| TestTheREADMEQuickstartIsTheQuickstart | docs | the README's quickstart is the quickstart |
| TestThePolicyDocExamplesAreAccepted | docs | the policy page's examples are accepted |
| **keygen_test.go** | | |
| TestKeygenPrintsAFreshMasterKeyAndStoresNothing | keygen | keygen prints a fresh master key and stores nothing |
| **version_test.go** | | |
| TestVersionNamesTheCommitAndItsDate | version | version names the commit and its date |
| **ci_test.go** | | |
| TestNoLegacyBrowserOrTemplTestsRemainInE2E | ci | no legacy browser or templ test is left in the end-to-end suites; CI runs the Playwright browser tests, and no templ |
| **events_test.go** | | |
| TestEventsFollowShowsRequestsAsTheyHappenThroughTheRealBinary | events | the event stream shows requests as they happen, and addresses only once they are turned on |
| TestKmanStopsWhileAClientFollowsTheFeed | events | kman stops while a client follows the events, without waiting for it |
| **metrics_test.go** | | |
| TestMetricsAreServedBehindTheAdminTokenAndOnTheOptInListener | metrics | metrics are served behind the admin token, and to anyone on the listener that is opted into |
| TestThereIsNoMetricsListenerUnlessConfigured | metrics | there is no metrics listener unless one is configured |
| **policypreview_test.go** | | |
| TestKeyUpdateWarnsOfExactlyWhatTheProxyThenRefuses | policypreview | a policy preview warns of exactly what the proxy then refuses |
| **canary_test.go** | | |
| TestACanaryFiresAnAlertThatNamesItAndWhereItWasPlanted | canary | a canary fires an alert that names it and where it was planted |
| **canary_deadline_test.go** | | |
| TestCanaryDeadlineGate | canary_deadline, which runs alone | a canary's alert and a disabled key's arrive within 5 s, under 256-way load and with a channel hung |
| **incidents_test.go** | | |
| TestACanaryOpensAnIncidentThatIsAcknowledgedAndResolvedByCLI | incidents | a canary's use opens an incident that is acknowledged, resolved and audited |
| **location_test.go** | | |
| TestANewCountryAfterTheLearningPeriodOpensAnIncidentThroughTheRealBinary | location | a new country after the learning period opens an incident |
| **retired_test.go** | | |
| TestARotatedOutSecretUsedAgainOpensAnIncident | retired | a rotated-out secret used again opens an incident |
| **alerts_test.go** | | |
| TestAlertsReachAWebhookSignedAndAHungChannelHoldsUpNoOther | alerts | alerts reach a webhook, signed, and a hung channel holds up no other |
| TestAnAlertThatCouldNotBeDeliveredIsSentAfterARestart | alerts | an alert that could not be delivered is sent after a restart |
| TestAChannelTestSendsAlertAndSaysWhenItFails | alerts | a channel's test sends an alert, and says when it fails |
| TestAProviderRefusingKmansCredentialIsAWarningThatHoldsNoSecret | alerts | an upstream refusing kman's credential is a warning that holds no secret |
| **secrets_test.go** | | |
| TestPlantedSecretsAppearOnlyWhereTheyAreMeantTo | secrets | planted secrets appear only where they are meant to |
| **uiapi_test.go** | | |
| TestMetricsRefusesTheDashboardCookie | uiapi | the metrics refuse a dashboard session |
| TestDashboardUsesASeparateListenerWithUnixAdmin | uiapi | with the admin API on a Unix socket, the dashboard has a listener of its own |
| TestDashboardDisabledKeepsTheAdminAPIAvailable | uiapi | the admin API is served when the dashboard … (2 settings) |
| TestDashboardAuditUsesForwardedBrowserAddressOnlyFromATrustedPeer | uiapi | with …, a sign-in that names a forwarded address is audited from … (3 settings) |
| TestAnOpenDashboardStreamDoesNotHoldKmanFromStopping | uiapi | an open dashboard stream does not hold kman from stopping |
| **rekey_test.go** | | |
| TestOnlineRekeyKeepsCredentialsAndInvalidatesOldMasterKey | rekey | a rekey while running keeps the credentials, and the old master key stops working |
| TestServeRefusesWhileAnotherProcessHoldsTheDatabaseExclusively | rekey | kman will not start while another process holds the database |
| **dayone_test.go** | | |
| TestBackupAndRestoreRoundTripThroughTheRealBinary | dayone | a backup is restored, and rolls back what came after it |
| TestRestoreWithTheWrongMasterKeyChangesNothing | dayone | a restore with the wrong master key changes nothing |
| TestPruneThroughTheRealBinaryIsAudited | dayone | a prune is audited, and refused for the future |
| TestNothingContactsGitHubUnlessTheOperatorRunsTheCheckOrOptsIn | dayone | nothing contacts GitHub unless the operator runs the check |
| TestUpdateCheckTrueMakesServeAskGitHubAtStartupAndNothingElse | dayone | with update_check on, kman asks GitHub as it starts, and nobody else |
| **admin_test.go** (its other tests) | | |
| TestAnAdminTokenIsCreatedUsedRevokedAndAudited | admin | an admin token is created, used, revoked and audited |
| TestTheAdminAPIServesItsOpenAPIDocument | admin | the admin API serves its OpenAPI document to anyone, and nothing else |

## Deliberate differences

- The client that sends the requests is the suite's own, not Go's. Where a Go test expects kman to record `go-http-client/1`, this suite expects `kman-e2e/1`.
- `install` has two tests with no Go counterpart: a system library that is missing is named, and musl is told to use the container. The Go kman needs neither.
- `install_ps1` takes the program to install as it is given one, and builds nothing. It always runs on Windows. Under WSL, where the Go tests cross-compile a `kman.exe`, it runs when `KMAN_E2E_WINDOWS_BIN` names one, and elsewhere only its check of the script's text runs. Its stand-ins for `cosign` and `gh` are batch files.
- The SDK page's table of presets is checked against the presets the kman under test serves, not against Go's list.
- The launcher and demo tests set up and sign in as the dashboard's own page does, with an `Origin`; the Go ones sent none.
- `version` is of the kman under test, so that must be built from the commit that is checked out.
- No behaviour of a moved test is left out.
- `geoip` also tests databases that kman.yaml names, which the Go tests do within the process (`cmd/kman/geoip_test.go`, `internal/gateway/address_test.go`): a country lock held by them, a lock whose database is gone, and a file that is no database.
- `health` has no Go counterpart: `cmd/kman/health_test.go` tests the routes and `kman healthcheck` within the process.
- The event stream is subscribed to once its headers are in, so the `events` tests send each request once, where the Go test sends again until an event shows.
- `secrets` sweeps more than the Go test does: both APIs' event streams, a proxied stream, the dashboard's pages, alerts, a canary and a channel, and every GET route of the published OpenAPI document. The Go test misreads the lists of keys and upstreams, and so never asks for a single one.
- `dayone` doesn't check the mode of the backup file, which the Go test writes itself.
