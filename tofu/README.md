# AIOStreams deployment

[main.tf](main.tf) declares the three containers, their Flux ingress ports,
the Cloudflare CNAMEs, and the AIOStreams profile presets. Both OpenTofu
providers run as Go binaries.

The mise tasks are TypeScript files under `.mise/tasks` and run with Bun.

```sh
mise run providers:build ::: providers:config
doppler run -p aiostreams -c prd -- scripts/tofu-flux init
doppler run -p aiostreams -c prd -- scripts/tofu-flux plan
```

The launcher reads backend credentials from `AIOSTREAMS_TOFU_R2_CREDENTIALS`.
Production state uses the private R2 object
`aiostreams-tofu-state/prd/terraform.tfstate` with locking.
Supply `CLOUDFLARE_API_TOKEN` in automation. On macOS the launcher can also
refresh a Cloudflare CLI login. The lock file covers Linux and macOS on AMD64 and ARM64. The provider workflow
builds an immutable mirror with a SHA-256 manifest for each `providers-v*` tag.
To use a published mirror, verify the manifest and extract the archive into
`providers/.mirror`. The local build refuses to overwrite a version with
a different binary.

## Playback preferences

Managed profiles, shared defaults and per-profile overrides are defined in
[profiles.tf](profiles.tf). See the [playback settings specification](../docs/profile-playback-settings.md)
for onboarding and state migration.

## Existing Flux service

The migration in [migration.tf](migration.tf) imports `aiostreams14` and drops
the old resource addresses from state with `destroy = false`. The Flux
provider uses `FLUX_ID_PRIVATE_KEY` from Doppler for Enterprise operations. It
checks the published spec and reports the count of instances whose running
containers match it. Owner-authenticated requests require verified HTTPS.
Network-wide requests use the Flux gateway. A self-signed ArcaneOS instance
needs an explicit SHA-256 certificate fingerprint in
`node_tls_fingerprints`, keyed by the node's HTTPS address. Provision that pin
from a trusted source before a move or certificate rotation. An unknown or
mismatched certificate blocks node-scoped verification and redeploy.

The provider defaults to zero-cost updates within the existing term and waits for
activation. It checks running images, environment, command, port bindings, CPU,
memory and mounted data. A soft redeploy is used for a confirmed stale instance
and preserves its volumes. The signed, encrypted operation journal is shared
in R2 and uses conditional writes. The provider checks both pending and confirmed
Flux messages before replacing a journal entry. After confirming that an
expired, absent message is unpaid, an operator can supply its exact hash via
`abandon_pending_hash`. A visible or confirmed operation cannot be abandoned
with this setting.

A paid in-place update requires a positive `update_budget_usd` on the service.
The provider submits within that cap and returns the message hash for external
checkout. To authorize up to 0.99 USD for one plan, pass
`-var=flux_update_budget_usd=0.99` when creating the plan. Omitting the cap also
blocks resubmission of an outstanding paid update.

A new registration requires a quote within `registration_budget_usd`; a paid
registration returns its hash for external checkout. `initial_term_blocks`
applies when registering. `deletion_policy = "retain"` leaves the service in
Flux until expiry. Using `"expire"` requests a short-term expiry. Retry deletion after expiry so OpenTofu
can confirm the service has disappeared before dropping the state entry.

## Runtime image rollouts

The Flux spec uses the stable `aio-prod`, `trakt-prod` and
`aio-admin-ingress-v1` tags for AIOStreams, the tracker and the gateway.
The promotion task selects the gateway with the Flux component name `caddy`.
CI publishes immutable image references and tested config
digests in each `images-v*` release's `runtime-images.json`.

Use the promotion task from an operator machine with Docker registry and
GitHub access. Omit `--apply` to check the release and inspect the deployed
digests. For an apply, use a fresh path for the rollout record.

```sh
doppler run -p aiostreams -c prd -- mise run runtime:promote trakt images-v2026.12.01.3
doppler run -p aiostreams -c prd -- mise run runtime:promote trakt images-v2026.12.01.3 --apply rollout.json
doppler run -p aiostreams -c prd -- mise run runtime:promote --rollback rollout.json --apply rollback.json
```

The task records the previous immutable reference before moving the tag.
It calls the owner-authenticated soft-redeploy route on the pinned Flux node,
then verifies the running digest, public ingress, sibling containers and
published spec hash. Rollouts use one running instance and leave the Flux spec
reference unchanged, so they use no spec-update quota. Run one promotion at a
time. Keep the rollout record for rollback, including if verification fails
after the tag moves.

Caddy forwards `/addons/public-tv/manifest.json` on the Trakt origin to AIOTV
in the AIOStreams container. This separate origin avoids AIOStreams routing
its own public origin directly to the application. Pebble supervises AIOTV
alongside AIOStreams and the optional Access-authenticated admin API. AIOTV
refreshes its XMLTV guide at startup and every six hours and serves the most
recent validated snapshot from `/app/data/aiotv`. The channels stream directly
from the broadcasters.

The same AIOTV process provides the `ÖRR Mediatheken` library. Its searchable
catalog uses the upstream `MediathekView.Api.dll` with `node-api-dotnet`. The
image build pins the GitHub release ZIP and corresponding source by SHA-256.
AIOTV remembers discovered programmes on its existing volume so their stream
links can be resolved across a process restart. OpenTofu enables the library
per profile.

FluxOS also checks tags automatically, every six hours by default. FluxOS
v8.25.0 documents the route in its
[router](https://github.com/RunOnFlux/flux/blob/v8.25.0/ZelBack/src/routes.js#L1083-L1087)
and covers image updates in its
[Enterprise integration test](https://github.com/RunOnFlux/flux/blob/v8.25.0/test-infra/runner/tests/20-image-update-redeploy.js#L201-L224).
AIOStreams can briefly return HTTP 502 while its single container starts.

## Usenet and profiles

The official Doppler provider reads `EWEKA_CREDENTIALS_JSON` from the isolated
`aiostreams/tofu` config using the read token
`AIOSTREAMS_TOFU_DOPPLER_TOKEN`. This config references the existing secret in
`aiostreams/prd` and contains only that application secret. Eweka credentials are
sensitive values in R2 state and saved plans. Its host, TLS port and connection
limit are declared in HCL. Flux receives an encrypted specification.

The AIOStreams provider reads `AIOSTREAMS_PROFILE_<NAME>_JSON` and the
integration secrets from Doppler. It adopts matching presets directly.
Refresh plans an in-place update for preset drift and adds a preset when it is
missing. Changing its profile, API origin or preset kind requires replacement. The provider writes with
`If-Match` and fails closed if the AIOStreams API lacks revision support.
The deployed AIOStreams image provides that check in the database update.
The provider never creates or removes the underlying user.

The registry in [profiles.tf](profiles.tf) holds the shared subtitle and
language defaults and each profile's Newznab, Trakt, Cinemeta, formatter and
stream preferences. A profile can override the shared defaults. The provider
manages the configured filters and global sort only. An omitted preference
stays unmanaged. An empty list clears it.

For an adoption or verification run that must not send writes, export
`FLUX_READ_ONLY=1` and `AIOSTREAMS_READ_ONLY=1` when invoking the launcher.

## AIOStreams runtime settings

The profile catalog declarations in [catalogs.tf](catalogs.tf) give the
Cinemeta movie and series libraries distinct names and hide the two empty
New catalogs. OpenTofu writes these overrides through the conditional
AIOStreams profile API. The provider retries HTTP 429 within a bounded wait
and keeps the original `If-Match` revision. A conflict requires a fresh plan.

The `local/aiostreams` provider manages both profile presets and individual
dashboard settings. `aiostreams_runtime_setting` uses AIOStreams' authenticated
dashboard API. It verifies changes against the API and rejects settings locked
by an environment variable or marked as requiring a restart. AIOStreams masks
secrets on read, so refresh checks their presence. The supplied values are
sensitive in OpenTofu and stored in the private R2 state.

OpenTofu creates a Cloudflare Access OIDC client with PKCE and restricts it to
the Jan Access group and the configured email address. AIOStreams uses that
email as the SSO username and explicitly grants it admin access. OpenTofu sets
the connection and permissions before enabling OIDC. These changes do not use
Flux spec update quota.

TMDB and Eweka were copied from the running environment into the AIOStreams
database before removing the env overrides. The launcher passes the existing
Doppler TMDB key to the runtime setting. The provider uses the dedicated Usenet
API for `usenet.providers` and verifies whether its masked passwords are set.

## Admin sidecar

Caddy forwards the admin port to the AIOStreams container on the Flux
application network. The Admin API runs there as an unprivileged
[Pebble](https://github.com/canonical/pebble/tree/v1.33.3) service.
Pebble restarts it independently and shuts down the container if the main
AIOStreams application exits.
OpenTofu uses
`AIOSTREAMS_ADMIN_ORIGIN`, `AIOSTREAMS_CF_ACCESS_CLIENT_ID` and
`AIOSTREAMS_CF_ACCESS_CLIENT_SECRET` from Doppler. Their source is the
sensitive `aiostreams_admin_service_credentials` output.

The provider calls `aio-admin.janw.eu/api/v1/dashboard/authorize` to obtain
the `CF_Authorization` cookie issued by Cloudflare Access. The Worker returns
the generated Flux HTTPS origin, which already has a valid certificate.
The provider sends just the signed assertion to that origin. The sidecar
validates its signature, issuer and audience before forwarding the limited
settings and Usenet requests with an internal AIOStreams admin session.

The ingress image blocks the password endpoint at the public and direct Flux
ingress. The sidecar's internal password login still depends on
`oidc.allowLocalLogin`. The Flux spec uses `aio-admin-ingress-v1` as the
rolling ingress image tag. Keep immutable release tags and verify the
running digest after moving it.

## Generated Flux API

The Speakeasy projection remains available for regenerating the Flux API
data source. Run `sh providers/flux/openapi/regenerate.sh` from the repository
root. The native service, its protocol client, and the AIOStreams provider
are maintained independently of generated files.

## Playback smoke test

Run `mise run profiles` to print the production manifest URL and Jellyfin
credentials for Jan and Menno.

From the repository root, verify a profile manifest with:

```sh
doppler run -p aiostreams -c prd -- node scripts/check-playback.mjs jan
```

Append a Stremio episode ID to also verify stream resolution and two playback
byte ranges. Set `BASE_URL` to check an alternate AIOStreams instance.

## Trakt list catalogs

The Trakt preset uses the OAuth account connected to its AIOStreams profile.
For Jan, omit `jan_trakt_list_ids` to expose all personal lists, set numeric
Trakt list IDs to expose a subset, or set `jan_trakt_list_ids = []` to disable
list catalogs. Movies and series with IMDb IDs appear in their respective
catalogs when they contain at least one title. List edits are made in Trakt. The existing watch-state integration
uses the same OAuth connection.

**My Library** uses the connected profile's Trakt history. It combines watched
movies and series, excluding series marked Dropped. Setting
`jan_trakt_list_ids = []` disables the Trakt catalog capability, including
My Library. Restricting the list IDs only filters personal lists.
