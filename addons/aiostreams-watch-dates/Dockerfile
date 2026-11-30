ARG AIO_IMAGE=janwer/aiostreams-kyun-spike@sha256:0d00750f58a13f71e0b336c48e427721bb432dd279c30eb812f96561d3f92873
FROM ${AIO_IMAGE} AS upstream
FROM alpine:3.24 AS patch
WORKDIR /patch
COPY --from=upstream /app/packages/core/dist/watch-state/handoff/pull.js .
COPY --from=upstream /app/packages/core/dist/db/repositories/users.js .
COPY --from=upstream /app/packages/server/dist/routes/api/user.js .
COPY *.patch .
RUN apk add --no-cache patch && patch -F 0 -p0 < pull.patch \
  && patch -F 0 -p0 < profile-revision-repository.patch \
  && patch -F 0 -p0 < profile-revision-api.patch
FROM upstream
COPY --from=patch /patch/pull.js /app/packages/core/dist/watch-state/handoff/pull.js
COPY --from=patch /patch/users.js /app/packages/core/dist/db/repositories/users.js
COPY --from=patch /patch/user.js /app/packages/server/dist/routes/api/user.js
