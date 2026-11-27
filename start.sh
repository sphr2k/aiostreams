#!/bin/sh
set -eu
b=/bin/busybox
export PATH="/usr/local/bin:$PATH"

if [ "${MAINTENANCE:-false}" = true ]; then
  exec /nodejs/bin/node -e 'require("node:http").createServer((q,r)=>{r.writeHead(q.url==="/wrapper-health"?200:503);r.end("maintenance")}).listen(process.env.PORT||3000,"0.0.0.0")'
fi

: "${STATE_BUCKET:?}" "${S3_ENDPOINT:?}" "${S3_REGION:?}"
db=/app/data/db.sqlite
cache=/app/data/cache
remote=":s3:${STATE_BUCKET}/nzb-v1/cache.tar.gz"
work=$("$b" mktemp -d /app/nzb-sync.XXXXXX)
export RCLONE_S3_PROVIDER=Other RCLONE_S3_ENV_AUTH=true
export RCLONE_S3_ENDPOINT="$S3_ENDPOINT" RCLONE_S3_REGION="$S3_REGION"
export RCLONE_S3_NO_CHECK_BUCKET=true
export AWS_REGION="$S3_REGION"
"$b" mkdir -p "$cache"

s3() {
  rclone --contimeout 3s --timeout 8s --retries 1 --low-level-retries 1 "$@"
}

if s3 copyto "$remote" "$work/cache.tar.gz" && [ -s "$work/cache.tar.gz" ]; then
  "$b" mkdir "$work/restored"
  if "$b" gzip -dc "$work/cache.tar.gz" > "$work/cache.tar" &&
    "$b" tar -xf "$work/cache.tar" -C "$work/restored"; then
    for name in grab-nzb grab-nzb.index.json; do
      if [ -e "$work/restored/$name" ] && [ ! -e "$cache/$name" ]; then
        "$b" mv "$work/restored/$name" "$cache/"
      fi
    done
    echo "Restored NZB file cache"
  fi
fi

sync_nzb() {
  if [ ! -s "$cache/grab-nzb.index.json" ] || [ ! -d "$cache/grab-nzb" ]; then
    return 0
  fi
  if ! "$b" tar -cf "$work/next.tar" -C "$cache" grab-nzb.index.json grab-nzb ||
    ! "$b" gzip -c "$work/next.tar" > "$work/next.tar.gz"; then
    return 1
  fi
  s3 copyto --checksum "$work/next.tar.gz" "$remote"
}

database_replica="s3://${STATE_BUCKET}/sqlite?endpoint=${S3_ENDPOINT}&region=${S3_REGION}"
if [ ! -e "$db" ]; then
  litestream restore -o "$db" "$database_replica"
  echo "Restored SQLite from Litestream for revision ${DEPLOYMENT_REVISION:-local}"
fi

# Litestream owns the application process and performs its final sync on SIGTERM.
# The background cache sync is independent and bounded by the rclone timeouts.
litestream replicate -exec "/nodejs/bin/node /app/packages/server/dist/server.js" "$db" "$database_replica" &
app=$!
(
  while "$b" sleep "${NZB_SYNC_SECONDS:-60}"; do
    sync_nzb || echo "NZB cache upload failed" >&2
  done
) &
sync=$!
stop() {
  kill -TERM "$sync" 2>/dev/null || true
  kill -TERM "$app" 2>/dev/null || true
}
trap stop TERM INT
status=0
wait "$app" || status=$?
if kill -0 "$app" 2>/dev/null; then
  wait "$app" || status=$?
fi
kill -TERM "$sync" 2>/dev/null || true
wait "$sync" 2>/dev/null || true
exit "$status"
