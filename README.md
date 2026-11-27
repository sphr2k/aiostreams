# AIOStreams on Scaleway

OpenTofu manages the existing Serverless Container, a private OCI registry and the
Object Storage bucket in Amsterdam. The overlay uses the pinned AIOStreams image
and starts it through Litestream. No AIOStreams application files are patched.

The container restores `db.sqlite` from the `sqlite/` replica before listening.
Initialize a new bucket with a Litestream one-shot replication of a valid database.
A missing or unavailable database replica blocks startup. Keep `SECRET_KEY` and the
public URL stable to preserve existing manifest URLs.

The wrapper restores the NZB cache archive from `nzb-v1/cache.tar.gz` and periodically
uploads the cache index and its NZB files together. Cache sync is best effort. The
archive excludes NNTP segments, torrent metadata and all other files. Bump
the archive prefix if the upstream cache format or NZB download behavior changes.

## Adopt an existing deployment

Before applying from a new checkout, restore the existing OpenTofu state and
the local profile records from secure storage. For the current deployment,
the original working copy is `deploy/scaleway` in the `stremio-native-worker`
workspace. Use one working copy for applies so both copies cannot diverge.

## Deploy

Set `TF_VAR_secret_key` and `TF_VAR_aiostreams_auth` from the existing deployment
secrets. Keep OpenTofu state in a protected location. It contains sensitive
resource attributes. This stack currently uses local state.

```sh
scw registry login region=nl-ams
docker buildx build --platform linux/amd64 --provenance=false --push \
  -t rg.nl-ams.scw.cloud/aiostreams-overlay/aiostreams:<release> .
tofu init
```

Set `image` to the pushed digest in `image.auto.tfvars`. Update an existing
Litestream deployment in two phases to avoid running two writers.

1. Run `tofu apply -var maintenance=true`. Wait for `/wrapper-health` to return
   HTTP 200 with body `maintenance` and for the previous Litestream process to
   shut down. The maintenance revision opens no database.
2. Run `tofu apply` to start the new writer. Keep the replica, profile URLs, and
   secret key from the previous deployment.
3. Verify the same manifest and episode links with
   `node check-manifest.mjs /path/to/local-profile.json`.

With minimum scale zero, allow at least 15 minutes of HTTP inactivity before
the cold-start check. Check container logs for a new instance and a SQLite
restore after that first request. Replication is asynchronous.

## Stremio profiles

`profiles.tf` defines the managed settings for Jan and Menno. The sync uses the
AIOStreams user API. It updates existing profiles in place and creates Menno's
profile on first apply. Store the local credential records under `.profiles/`
with restricted permissions and back them up securely. On another machine,
restore those records before applying. Each record contains the current install
URL and the password required to update the profile. Share only the intended
profile's manifest URL.

Jan's existing credential record must be placed at `.profiles/jan.json` before
the first apply. The Newznab configuration defaults to `/tmp/config` and may be
set with `newznab_config_path`. Both profiles use the globally configured NNTP
provider through AIOStreams. A change to the declaration, sync script, or
credentials triggers a sync. To reapply after a manual Web-UI edit, run
`tofu apply -replace='terraform_data.profile["jan"]'` (or use `menno`).
