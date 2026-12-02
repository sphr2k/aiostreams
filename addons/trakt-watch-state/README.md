# Trakt Watch State for AIOStreams

AIOStreams reads seen movies and episodes from Trakt and reports completed
playback and manual played/unplayed marks back over the public `watch_state`
v2 protocol. The tracker uses IMDb IDs and numbered episodes, as Cinemeta
does. Completed playback can add a separate Trakt history entry per minute.
Manual watched marks are idempotent. Unplaying a title removes its Trakt
history entries. AIOStreams receives the latest watched timestamp per video.

Playback start and pause sync through Trakt scrobbling. Stopping before
completion saves a resume point when the playback event includes the duration.
AIOStreams imports paused progress and uses Trakt's runtime when available.

Trakt's heart favourites for movies and shows sync with AIOStreams favourites.
Episode favourites are local to AIOStreams. The Trakt watchlist remains separate. Ratings sync
for movies, shows, seasons and episodes. Outbound ratings are rounded to
Trakt's 1 to 10 scale. Unfavouriting and clearing a rating send explicit
removals. An unreadable list is omitted so AIOStreams keeps its last import.

Trakt's dropped shows are synced per profile so AIOStreams can hide them from
Next Up and Upcoming while retaining their watched episodes. Removing a show
from Trakt's dropped list makes it eligible again. If the dropped list cannot
be read completely, AIOStreams keeps the previously imported drop state.

Each AIOStreams configuration gets its own add-on URL and separately
authorized Trakt account. The service stores only hashes of add-on URL keys,
and scopes OAuth credentials and event deduplication to that hash. Keep
each URL private because it authorizes both reading and writing.

## Configure and run

Use Node.js 24 with `npm ci` or build the image from the repository root:

```sh
docker buildx build --platform linux/amd64 addons/trakt-watch-state
```

Create a [Trakt OAuth application](https://app.trakt.tv/oauth/applications)
and register `https://<tracker-host>/oauth/callback` as its redirect URI.
Set `TRAKT_CLIENT_ID` and the matching `TRAKT_REDIRECT_URI`. Trakt uses
Authorization Code with PKCE and does not need a client secret.
For PostgreSQL, set `DATABASE_URI` to the connection URL. AIOStreams and
the tracker can use the same database. The tracker owns the
`trakt_tracker_*` tables. For Turso, set `DATABASE_URI` and
`TURSO_AUTH_TOKEN`. Local development can use `DATA_DIR` (default
`./data`) for SQLite.

Run the tracker with `node server.mjs`. The default listener is
`127.0.0.1:8787`. For each AIOStreams configuration choose a distinct
`ADDON_KEY` and run `node server.mjs authorize` with that key and the
same database and OAuth settings. Open the URL it prints before the
ten-minute login expires and approve access in Trakt. The HTTPS callback
exchanges the authorization code and stores the session in the configured database.

Serve the add-on over HTTPS on an origin distinct from AIOStreams.
Add `https://<tracker-host>/<ADDON_KEY>/manifest.json` as a custom add-on
and select it under the intended AIOStreams configuration's **Trackers**
settings. Exclude these URLs from access logs. Use the AIOStreams app or
a Jellyfin client for playback reports. The one-time Plex import runs
separately through PlexTraktSync.

## FluxCloud

The Flux specification defines the tracker image and its HTTPS callback.
The OpenTofu configuration selects Jan for tracker installation. Register
`https://trakt.streams.janw.eu/oauth/callback` in the Trakt app before
starting authorization from the repository root:

```sh
doppler run -p aiostreams -c prd -- sh -ec '
  export ADDON_KEY="$(printf "%s" "$TRAKT_PROFILE_KEYS_JSON" | jq -er .jan)"
  export TRAKT_REDIRECT_URI="https://trakt.streams.janw.eu/oauth/callback"
  exec node addons/trakt-watch-state/server.mjs authorize
'
```

After approving access in Trakt, apply the [Flux configuration](../../tofu/README.md).
The profile installer checks that it can read the Trakt history before
saving the tracker to the selected AIOStreams profile.

Run `npm test` for the tracker integration test with simulated Trakt
responses and two independent AIOStreams profiles. Set `TEST_POSTGRES_URL`
to a disposable PostgreSQL database to exercise the same test against it.

## OpenAPI compatibility

Trakt's published OpenAPI describes the history endpoint with a required
item ID. The live API also accepts history by media type without an ID.
`openapi/prepare.mts` copies the operation to `/sync/history/{type}`,
keeps the original operation, and uses the upstream route if it is added.
Regenerate the bundled history client with Node 24 or newer, Bun and jq:

```sh
sh openapi/regenerate.sh /absolute/path/to/trakt-openapi.json
```

The tracker uses this client for episode history and shares its existing Trakt
HTTP transport, including timeouts and OAuth refresh handling.

## Watched dates and reconciliation

The complete watched snapshot includes an optional `watchedAt` map, keyed by IDs
from `watched.movies` and `watched.episodes`, with Unix milliseconds from Trakt.
The snapshot version changes when a date changes. A failed page aborts the pull
so AIOStreams retains its last successful snapshot. The production AIOStreams
image applies the compatibility patch in `overlays/aiostreams`.
Older consumers still receive the same watched ID lists.

AIOStreams checks active profiles in the background at the configured
`WATCH_STATE_PULL_INTERVAL` (30 minutes by default) and can refresh a stale
profile on demand. Reconcile default-profile local playback using the
connection time as the cutoff. From the repository root, omit item IDs
to preview:

```sh
doppler run -p aiostreams -c prd -- node addons/trakt-watch-state/reconcile.mjs jan '<connection-time-ISO8601>'
```

Append the selected IMDb movie or episode IDs from the preview to deliver
them. The script rechecks the Trakt snapshot and preserves the recorded
playback time at Trakt's minute precision. Imports and undated local rows are excluded.

## Watched snapshot and diagnostics

The first pull loads watched history from Trakt. Subsequent pulls share a
per-profile snapshot for 60 seconds. When an active profile pulls after that
window, the tracker serves the previous complete snapshot while refreshing it
in the background. During a transient failure the fallback is limited to ten
minutes. A successful local history write or reauthorization invalidates the
snapshot. Playback progress, favourites and ratings are read on each pull.
The snapshot cache is in memory and warms up again after a restart.

JSON log events `watched_snapshot` and `watch_state_request` report refresh and
request duration, snapshot age at refresh, and request and HTTP 429 counters
per direction. Counters reset on restart. Log events omit profile keys, OAuth
tokens and title names. Setting `WATCHED_SNAPSHOT_TTL_MS=0` forces synchronous
history pulls for diagnostics.
