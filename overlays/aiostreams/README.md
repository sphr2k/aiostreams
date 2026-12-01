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
docker buildx build --platform linux/amd64 overlays/aiostreams
```
