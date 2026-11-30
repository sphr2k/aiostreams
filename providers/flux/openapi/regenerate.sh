#!/bin/sh
set -eu

provider_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
generator_commit=9d29688bae70cbb2697bb27fbc486ea21eb0d41f
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
generator_dir="$scratch/generator"
output_dir="$scratch/output"

git clone --quiet --depth 1 --branch v2.969.4 \
  https://github.com/speakeasy-api/openapi-generation.git "$generator_dir"
test "$(git -C "$generator_dir" rev-parse HEAD)" = "$generator_commit"

mkdir -p "$output_dir/.speakeasy"
cp "$provider_dir/openapi/gen.yaml" "$output_dir/.speakeasy/gen.yaml"
export SPEAKEASY_DISABLE_TELEMETRY=true
(
  cd "$generator_dir"
  go run ./cmd/overlay -s "$provider_dir/openapi/spec.json" \
    -overlay "$provider_dir/openapi/provider.overlay.yaml" -out "$scratch/flux.yaml"
  go run ./cmd/generate -s "$scratch/flux.yaml" -o "$output_dir" \
    -l terraform --license agpl-3.0-only --skip-compile --skip-versioning
)
rsync -a --delete \
  --exclude='/aiostreams/' --exclude='/fluxos/' \
  --exclude='/provider/provider.go' --exclude='/provider/managed_app*.go' \
  --exclude='/provider/service*.go' --exclude='/provider/operation_lock.go' \
  --include='*/' --include='*.go' --include='LICENSE' --include='NOTICE' \
  --exclude='*' "$output_dir/internal/" "$provider_dir/internal/"
cp "$output_dir/LICENSE" "$output_dir/NOTICE" "$provider_dir/"
cd "$provider_dir"
go mod tidy
