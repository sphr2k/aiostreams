VERSION := 0.5.5
MIRROR ?= $(CURDIR)/.mirror
TARGET_OS ?= $(shell go env GOOS)
TARGET_ARCH ?= $(shell go env GOARCH)
PLATFORM := $(TARGET_OS)_$(TARGET_ARCH)
REGISTRY := registry.opentofu.org/local

.PHONY: build build-flux build-aiostreams config test

build: build-flux build-aiostreams

build-flux build-aiostreams: build-%:
	@set -eu; \
	dir="$(MIRROR)/$(REGISTRY)/$*/$(VERSION)/$(PLATFORM)"; \
	binary="$$dir/terraform-provider-$*_v$(VERSION)"; \
	mkdir -p "$$dir"; \
	stage=$$(mktemp -d); \
	trap 'rm -rf "$$stage"' EXIT; \
	GOOS="$(TARGET_OS)" GOARCH="$(TARGET_ARCH)" CGO_ENABLED=0 go -C $* build -trimpath -buildvcs=false -ldflags="-X main.version=$(VERSION)" -o "$$stage/provider" "./cmd/terraform-provider-$*"; \
	if test -f "$$binary"; then \
	  cmp -s "$$stage/provider" "$$binary" || { echo "Provider $* $(VERSION) already exists with a different checksum. Bump VERSION." >&2; exit 1; }; \
	else \
	  install -m 755 "$$stage/provider" "$$binary"; \
	fi

test:
	go -C flux test ./...
	go -C flux vet ./...
	go -C aiostreams test ./...
	go -C aiostreams vet ./...

config:
	mkdir -p "$(MIRROR)"
	printf '%s\n' 'provider_installation {' '  filesystem_mirror {' '    path = "$(abspath $(MIRROR))"' '    include = ["$(REGISTRY)/flux", "$(REGISTRY)/aiostreams"]' '  }' '  direct {' '    exclude = ["$(REGISTRY)/flux", "$(REGISTRY)/aiostreams"]' '  }' '}' > "$(MIRROR)/tofu.rc"
