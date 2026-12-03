ARG AIO_IMAGE=janwer/aiostreams-kyun-spike@sha256:0d00750f58a13f71e0b336c48e427721bb432dd279c30eb812f96561d3f92873
FROM ${AIO_IMAGE} AS upstream

FROM scratch AS pebble-amd64
ADD --checksum=sha256:4fd0e4312a0c2d6b437d24fb74c5c4bfbc590a226a8a7e748270d851736b1c71 https://github.com/canonical/pebble/releases/download/v1.33.3/pebble_v1.33.3_linux_amd64.tar.gz /pebble.tar.gz
FROM scratch AS pebble-arm64
ADD --checksum=sha256:9b1adb2cd2fbd22511d0fb82fb690de28073695310157edadd85277ce73c1b00 https://github.com/canonical/pebble/releases/download/v1.33.3/pebble_v1.33.3_linux_arm64.tar.gz /pebble.tar.gz
FROM pebble-${TARGETARCH} AS pebble-release

FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS mediathek-release
ADD --checksum=sha256:b51aab2531c9b634fba9473a40560561519e1dd51364694954f2daccc323a3be https://github.com/CatNoir2006/jellyfin-plugin-MediathekViewDL/releases/download/v0.8.4.0/mediathek-downloader_0.8.4.0.zip /tmp/mediathek.zip
ADD --checksum=sha256:18e89e625a879f0d852daab556654259accc1f6ab1fda36f62656e3efa01ed9d https://codeload.github.com/CatNoir2006/jellyfin-plugin-MediathekViewDL/tar.gz/refs/tags/v0.8.4.0 /upstream/source-v0.8.4.0.tar.gz
RUN unzip /tmp/mediathek.zip MediathekView.Api.dll -d /upstream \
    && tar -xOzf /upstream/source-v0.8.4.0.tar.gz jellyfin-plugin-MediathekViewDL-0.8.4.0/LICENSE > /upstream/LICENSE

FROM mcr.microsoft.com/dotnet/sdk:10.0@sha256:cf3f65c82e25016f002204a1940137934f5a368b4fa7084b6b744b08a4832eff AS mediathek-bridge
WORKDIR /bridge
COPY --from=mediathek-release /upstream/MediathekView.Api.dll /upstream/
COPY services/aiotv/dotnet/Aiotv.Mediathek.csproj services/aiotv/dotnet/packages.lock.json ./
RUN dotnet restore --locked-mode
COPY services/aiotv/dotnet/SearchBridge.cs ./
RUN dotnet publish --no-restore -c Release -o /build/mediathek

FROM mcr.microsoft.com/dotnet/runtime:10.0@sha256:116e9caba2b281671b9157a5ca8d1171ec0868b5cd00272500ab13a6dc384a48 AS dotnet-runtime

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
COPY --from=upstream /app/packages/server/dist/routes/jellyfin/playback.js /files/
COPY --from=upstream /app/packages/server/dist/routes/jellyfin/context.js /files/
RUN node overlays.mjs /files

WORKDIR /runtime/admin
COPY services/aiostreams-admin/package.json services/aiostreams-admin/package-lock.json ./
RUN npm ci --omit=dev
COPY services/aiostreams-admin/server.mjs ./
WORKDIR /runtime/aiotv
COPY services/aiotv/package.json services/aiotv/package-lock.json ./
RUN npm ci --omit=dev
COPY services/aiotv/server.mjs services/aiotv/epg-refresh.mjs services/aiotv/mediathek.mjs services/aiotv/mediathek-client.mjs ./
COPY --from=mediathek-bridge /build/mediathek /runtime/aiotv/dotnet
RUN apt-get update -qq \
    && apt-get install -y --no-install-recommends libicu72 \
    && install -d /runtime/icu \
    && cp -a /usr/lib/*-linux-gnu/libicu*.so.72* /runtime/icu/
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
COPY --from=overlay /files/playback.js /app/packages/server/dist/routes/jellyfin/playback.js
COPY --from=overlay /files/context.js /app/packages/server/dist/routes/jellyfin/context.js
COPY --from=overlay /pebble/bin/pebble /usr/local/bin/pebble
COPY --from=overlay /pebble/doc/ /usr/local/share/doc/pebble/
COPY --from=overlay /runtime /app/runtime
COPY --from=dotnet-runtime /usr/share/dotnet /app/runtime/dotnet
COPY --from=mediathek-release /upstream/LICENSE /upstream/source-v0.8.4.0.tar.gz /usr/local/share/doc/aiotv/
COPY services/aiotv/dotnet/ /usr/local/share/doc/aiotv/adapter/
COPY overlays/aiostreams/start-runtime.mjs /app/runtime/start.mjs
COPY overlays/aiostreams/runtime.yaml /var/lib/pebble/layers/001-runtime.yaml
COPY overlays/aiostreams/admin.yaml /app/runtime/admin.yaml
ENV PEBBLE=/var/lib/pebble
ENTRYPOINT ["/nodejs/bin/node", "/app/runtime/start.mjs"]
CMD []
