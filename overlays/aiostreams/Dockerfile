ARG AIO_IMAGE=janwer/aiostreams-kyun-spike@sha256:0d00750f58a13f71e0b336c48e427721bb432dd279c30eb812f96561d3f92873
FROM ${AIO_IMAGE} AS upstream

FROM scratch AS pebble-amd64
ADD --checksum=sha256:4fd0e4312a0c2d6b437d24fb74c5c4bfbc590a226a8a7e748270d851736b1c71 https://github.com/canonical/pebble/releases/download/v1.33.3/pebble_v1.33.3_linux_amd64.tar.gz /pebble.tar.gz
FROM scratch AS pebble-arm64
ADD --checksum=sha256:9b1adb2cd2fbd22511d0fb82fb690de28073695310157edadd85277ce73c1b00 https://github.com/canonical/pebble/releases/download/v1.33.3/pebble_v1.33.3_linux_arm64.tar.gz /pebble.tar.gz
FROM pebble-${TARGETARCH} AS pebble-release

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS overlay
WORKDIR /overlay
COPY overlays/aiostreams/package.json overlays/aiostreams/package-lock.json ./
RUN npm ci --omit=dev
COPY overlays/aiostreams/overlays.mjs ./
COPY --from=upstream /app/packages/core/dist/watch-state/handoff/pull.js /files/
COPY --from=upstream /app/packages/core/dist/db/repositories/users.js /files/
COPY --from=upstream /app/packages/core/dist/db/repositories/watch-state.js /files/
COPY --from=upstream /app/packages/server/dist/routes/api/user.js /files/
COPY --from=upstream /app/packages/server/dist/routes/jellyfin/library.js /files/
RUN node overlays.mjs /files

WORKDIR /runtime/admin
COPY services/aiostreams-admin/package.json services/aiostreams-admin/package-lock.json ./
RUN npm ci --omit=dev
COPY services/aiostreams-admin/server.mjs ./
WORKDIR /runtime/aiotv
COPY services/aiotv/package.json services/aiotv/package-lock.json ./
RUN npm ci --omit=dev
COPY services/aiotv/server.mjs services/aiotv/epg-refresh.mjs ./
RUN --mount=type=bind,from=pebble-release,source=/pebble.tar.gz,target=/tmp/pebble.tar.gz \
    install -d /pebble/bin /pebble/doc \
    && tar -xzf /tmp/pebble.tar.gz -C /pebble/bin pebble \
    && tar -xzf /tmp/pebble.tar.gz -C /pebble/doc COPYING README.md

FROM upstream
COPY --from=overlay /files/pull.js /app/packages/core/dist/watch-state/handoff/pull.js
COPY --from=overlay /files/users.js /app/packages/core/dist/db/repositories/users.js
COPY --from=overlay /files/watch-state.js /app/packages/core/dist/db/repositories/watch-state.js
COPY --from=overlay /files/user.js /app/packages/server/dist/routes/api/user.js
COPY --from=overlay /files/library.js /app/packages/server/dist/routes/jellyfin/library.js
COPY --from=overlay /pebble/bin/pebble /usr/local/bin/pebble
COPY --from=overlay /pebble/doc/ /usr/local/share/doc/pebble/
COPY --from=overlay /runtime /app/runtime
COPY overlays/aiostreams/start-runtime.mjs /app/runtime/start.mjs
COPY overlays/aiostreams/runtime.yaml /var/lib/pebble/layers/001-runtime.yaml
COPY overlays/aiostreams/admin.yaml /app/runtime/admin.yaml
ENV PEBBLE=/var/lib/pebble
ENTRYPOINT ["/nodejs/bin/node", "/app/runtime/start.mjs"]
CMD []
