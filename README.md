# AIOStreams on Scaleway

OpenTofu manages the existing Serverless Container, a public OCI registry and the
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

From a new checkout, restore the protected records under `.profiles/` and run
`bun run tofu init` with the backend credentials described below. Use this
checkout for applies. The old `stremio-native-worker/deploy/scaleway` checkout
predates the remote backend.

## Repository layout

- `container/` contains the overlay image and its runtime entrypoint.
- `scripts/` contains profile synchronization and manifest verification.
- `tofu/` contains the OpenTofu configuration, provider lockfile and deployment values.
- The repository root contains development tooling.
- `.profiles/` is the local, Git-ignored directory for profile credentials.

## Local tooling

Run `bun install --frozen-lockfile` to install the pinned Vite Plus tooling.
Use `bun run check` for lint and format validation, or `bun run fmt` to format
the MJS scripts. The container runs `container/start.mjs` with the Node.js runtime already
in the upstream image.

## Deploy

`bun run tofu` loads `SECRET_KEY` and `AIOSTREAMS_AUTH` from the ignored
`.profiles/deployment-secrets.json`. Environment variables `TF_VAR_secret_key`
and `TF_VAR_aiostreams_auth` take precedence. OpenTofu state lives in a private, versioned S3 bucket in a dedicated
Scaleway project, with native S3 locking. The state bucket and its IAM identity
are bootstrap resources outside the deployment state.

`bun run tofu` reads the backend key from the ignored
`.profiles/tofu-backend.json` unless AWS environment credentials or
`AWS_PROFILE` are supplied. For direct OpenTofu commands, load that key as
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` or use the corresponding AWS
profile. Keep a secure backup of the backend and profile credentials.

```sh
scw registry login region=nl-ams
docker buildx build --platform linux/amd64 --provenance=false --push \
  -t rg.nl-ams.scw.cloud/aiostreams-overlay/aiostreams:<release> ./container
bun run tofu init
```

Set `image` to the pushed digest in `tofu/image.auto.tfvars`. Update an existing
Litestream deployment in two phases to avoid running two writers.

1. Run `bun run tofu apply -var=maintenance=true`. Wait for `/wrapper-health` to return
   HTTP 200 with body `maintenance` and for the previous Litestream process to
   shut down. The maintenance revision opens no database.
2. Run `bun run tofu apply` to start the new writer. Keep the replica, profile URLs, and
   secret key from the previous deployment.
   For profile-only changes, run `bun run tofu apply` directly. Run
   `bun run profiles` to print both private manifest URLs to your terminal.
3. Verify the same manifest and episode links with
   `node scripts/check-manifest.mjs /path/to/local-profile.json`.

With minimum scale zero, allow at least 15 minutes of HTTP inactivity before
the cold-start check. Check container logs for a new instance and a SQLite
restore after that first request. Replication is asynchronous.

## Stremio profiles

`tofu/profiles.tf` defines the managed settings for Jan and Menno. The sync uses the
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
`bun run tofu apply -replace='terraform_data.profile["jan"]'` (or use `menno`).
