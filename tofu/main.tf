terraform {
  required_version = ">= 1.10.0"

  required_providers {
    flux = {
      source  = "local/flux"
      version = "0.5.16"
    }
    aiostreams = {
      source  = "local/aiostreams"
      version = "0.5.16"
    }
    doppler = {
      source  = "DopplerHQ/doppler"
      version = "1.23.2"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.29.0"
    }
  }
}

variable "flux_update_budget_usd" {
  description = "Optional cap for a paid Flux in-place update. Omit for free updates only."
  type        = number
  default     = null
}

locals {
  # ArcaneOS presents a self-signed node certificate on API port + 1.
  node_tls_fingerprints = {
    "80.208.17.24:16158" = "57EABFBCB3B3CF9487F022B339BB8ED820424A031204ED46C77CB7FE223CDFB3"
  }
}

provider "flux" {
  node_tls_fingerprints = local.node_tls_fingerprints
  journal_bucket        = "aiostreams-tofu-state"
  journal_endpoint      = "https://456d2dfa5fb8925920dcfc42d77b3604.r2.cloudflarestorage.com"
}

data "doppler_secrets" "eweka" {
  project = "aiostreams"
  config  = "tofu"
}

locals {
  eweka = jsondecode(data.doppler_secrets.eweka.map.EWEKA_CREDENTIALS_JSON)
  usenet_providers = [{
    id             = "eweka"
    name           = "Eweka"
    host           = "news.eweka.nl"
    port           = 563
    tls            = true
    maxConnections = 8
    priority       = 0
    enabled        = true
    username       = local.eweka.username
    password       = local.eweka.password
  }]
  app_name   = "aiostreams14"
  app_port   = 3000
  trakt_port = 8787
  ingress = {
    app   = { domain = "streams.janw.eu", public_port = 31301, container_port = 8080 }
    trakt = { domain = "trakt.streams.janw.eu", public_port = 31302, container_port = 8788 }
  }
  app_origin   = "https://${local.ingress.app.domain}"
  trakt_origin = "https://${local.ingress.trakt.domain}"
}

resource "flux_service" "stream" {
  name                = local.app_name
  description         = "AIOStreams and Trakt Watch State"
  instances           = 1
  initial_term_blocks = 40320
  deletion_policy     = "retain"
  update_budget_usd   = var.flux_update_budget_usd
  regions             = ["acEU"]

  containers = concat([
    {
      name        = "aio"
      description = "AIOStreams server"
      image       = "janwer/aiostreams-kyun-spike:aio-prod"
      cpu         = 0.8
      memory_mb   = 1600
      disk_gb     = 8
      data_path   = "/app/data"
      environment = { BASE_URL = local.app_origin, PORT = tostring(local.app_port) }
      secrets = merge({
        DATABASE_URI     = "AIOSTREAMS_DATABASE_URI"
        SECRET_KEY       = "SECRET_KEY"
        TURSO_AUTH_TOKEN = "TURSO_AUTH_TOKEN"
        AIOSTREAMS_AUTH  = "AIOSTREAMS_AUTH"
        }, nonsensitive(var.aiostreams_runtime_tmdb_api_key != null) ? {} : {
        TMDB_API_KEY = "TMDB_API_KEY"
      })
      secret_values = var.aiostreams_runtime_usenet ? {} : {
        USENET_PROVIDERS = jsonencode(local.usenet_providers)
      }
    },
    {
      name        = "trakt"
      description = "Trakt watch-state tracker"
      image       = "janwer/aiostreams-kyun-spike:trakt-prod"
      cpu         = 0.1
      memory_mb   = 200
      disk_gb     = 1
      data_path   = "/app/data"
      environment = { TRAKT_REDIRECT_URI = "${local.trakt_origin}/oauth/callback", PORT = tostring(local.trakt_port) }
      secrets = {
        DATABASE_URI     = "DATABASE_URI"
        TURSO_AUTH_TOKEN = "TURSO_AUTH_TOKEN"
        TRAKT_CLIENT_ID  = "TRAKT_CLIENT_ID"
      }
    },
    {
      name        = "caddy"
      description = "HTTP ingress proxy"
      image       = "caddy:2-alpine"
      cpu         = 0.1
      memory_mb   = var.aiostreams_admin_sidecar_enabled ? 100 : 200
      disk_gb     = 1
      data_path   = "/data"
      ports       = concat([local.ingress.app, local.ingress.trakt], var.aiostreams_admin_sidecar_enabled ? [local.admin_ingress] : [])
      command = [
        "sh", "-ec",
        "printf \"%b\" \"$CADDY_CONFIG\" >/tmp/Caddyfile; exec caddy run --config /tmp/Caddyfile --adapter caddyfile"
      ]
      environment = {
        CADDY_CONFIG = replace(templatefile("${path.module}/Caddyfile.tftpl", {
          admin_enabled    = var.aiostreams_admin_sidecar_enabled
          admin_proxy_port = local.admin_ingress.container_port
          admin_port       = local.admin_port
          app_name         = local.app_name
          app_port         = local.app_port
          trakt_port       = local.trakt_port
          app_proxy_port   = local.ingress.app.container_port
          trakt_proxy_port = local.ingress.trakt.container_port
        }), "\n", "\\n")
      }
    }
    ], var.aiostreams_admin_sidecar_enabled ? [{
      name        = "admin"
      description = "Access-authenticated AIOStreams administration"
      image       = "janwer/aiostreams-kyun-spike:aio-admin-20261202-1"
      cpu         = 0.1
      memory_mb   = 100
      disk_gb     = 1
      data_path   = "/tmp"
      environment = {
        AIO_ORIGIN         = "http://fluxaio_${local.app_name}:${local.app_port}"
        CF_ACCESS_ISSUER   = "https://janw.cloudflareaccess.com"
        CF_ACCESS_AUDIENCE = cloudflare_zero_trust_access_application.aiostreams_admin[0].aud
        BIND_HOST          = "0.0.0.0"
        PORT               = tostring(local.admin_port)
      }
      secrets = { AIOSTREAMS_AUTH = "AIOSTREAMS_AUTH" }
  }] : [])

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_dns_record" "stream" {
  for_each = {
    app             = merge(local.ingress.app, { domain = "stream.janw.eu" })
    trakt           = merge(local.ingress.trakt, { domain = "trakt.stream.janw.eu" })
    temporary_app   = local.ingress.app
    temporary_trakt = local.ingress.trakt
  }

  zone_id = local.dns_zone
  name    = each.value.domain
  type    = "CNAME"
  content = "${flux_service.stream.name}_${each.value.public_port}.app.runonflux.io"
  proxied = false
  ttl     = 300

  lifecycle {
    prevent_destroy = true
  }
}

output "deployment" {
  value = {
    active_hash       = flux_service.stream.active_hash
    running_instances = flux_service.stream.running_instances
    expires_at_block  = flux_service.stream.expires_at_block
  }
}

output "runtime_rollout_target" {
  description = "Deployment and pinned node endpoints for digest-based image promotion."
  value = {
    app                   = flux_service.stream.name
    node_tls_fingerprints = local.node_tls_fingerprints
    components            = [for container in flux_service.stream.containers : container.name]
    health = {
      aio   = { url = local.app_origin, status = 200 }
      trakt = { url = "${local.trakt_origin}/oauth/callback", status = 400 }
    }
  }
}
