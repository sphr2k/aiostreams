# AIOStreams runtime overlays

The Docker build starts from a pinned AIOStreams image and applies the
ast-grep rules in [overlays.mjs](overlays.mjs) to its JavaScript modules.
The rules preserve profile revision checks and per-item watched timestamps.
The Resume overlay shows series after the first watched episode and filters
dropped series. Playback positions stay available when opening an episode
directly.
Next Up shows partially watched series and hides dropped series until they
are restored in Trakt.

An overlay fails the build when its anchor is missing or ambiguous. When
updating the base image, run the Docker build and review any changed anchors.

```sh
npm ci --prefix overlays/aiostreams
node --test overlays/aiostreams/overlays.test.mjs
docker buildx build --platform linux/amd64 --file overlays/aiostreams/Dockerfile .
```

## Runtime releases and upstream upgrades

Pebble runs as PID 1 in the AIOStreams container. Its layers supervise the
AIOStreams application, AIOTV and the optional admin API. The admin API and
AIOTV run with separate UIDs and receive only their own environment.

Update the pinned `AIO_IMAGE` digest in a pull request. The **Runtime images**
workflow builds the Linux AMD64 runtime candidates and runs the tracker contract on
the actual tracker image. It also starts the built AIOStreams image with a
disposable profile and checks Jellyfin sorting across pages, watch-date
backfill and corrections in History, recovery after a failed pull, and
playback, manual watched marks and favourites against a fixture.

A tag matching `images-v*` publishes the tested candidates to GHCR under
commit tags. The `runtime-images` workflow artifact records their Git commit,
base image digests, config digests and published manifest references.
Deploy via the existing Flux rollout procedure and record the selected
published digests. Roll back by restoring the previous release digest and
verifying the running config digest.
