#!/bin/sh
set -eu
input=${1:?Pass the Trakt OpenAPI JSON file}
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
node openapi/prepare.mts "$input" > "$scratch/prepared.json"
jq '.paths |= with_entries(select(.key == "/sync/history/{type}"))' "$scratch/prepared.json" > "$scratch/history.json"
npm exec --yes --package typescript@5.9.3 --package @hey-api/openapi-ts@0.99.0 -- \
  openapi-ts -i "$scratch/history.json" -o "$scratch/client" -c @hey-api/client-fetch
output="$(pwd)/openapi/history.gen.mjs"
(cd "$scratch" && bun build client/index.ts --target=node --outfile="$output")
