ARG AIO_IMAGE=janwer/aiostreams-kyun-spike@sha256:0d00750f58a13f71e0b336c48e427721bb432dd279c30eb812f96561d3f92873
FROM ${AIO_IMAGE} AS upstream
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS overlay
WORKDIR /overlay
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY overlays.mjs ./
COPY --from=upstream /app/packages/core/dist/watch-state/handoff/pull.js /files/
COPY --from=upstream /app/packages/core/dist/db/repositories/users.js /files/
COPY --from=upstream /app/packages/core/dist/db/repositories/watch-state.js /files/
COPY --from=upstream /app/packages/server/dist/routes/api/user.js /files/
COPY --from=upstream /app/packages/server/dist/routes/jellyfin/library.js /files/
RUN node overlays.mjs /files

FROM upstream
COPY --from=overlay /files/pull.js /app/packages/core/dist/watch-state/handoff/pull.js
COPY --from=overlay /files/users.js /app/packages/core/dist/db/repositories/users.js
COPY --from=overlay /files/watch-state.js /app/packages/core/dist/db/repositories/watch-state.js
COPY --from=overlay /files/user.js /app/packages/server/dist/routes/api/user.js
COPY --from=overlay /files/library.js /app/packages/server/dist/routes/jellyfin/library.js
