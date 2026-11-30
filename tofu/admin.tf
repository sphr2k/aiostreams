variable "aiostreams_admin_sidecar_enabled" {
  description = "Deploy the Access-authenticated AIOStreams settings sidecar."
  type        = bool
  default     = true
}

locals {
  access_account = "456d2dfa5fb8925920dcfc42d77b3604"
  admin_ingress  = { domain = "aio-admin.janw.eu", public_port = 31303, container_port = 8789 }
}

resource "cloudflare_zero_trust_access_service_token" "aiostreams_admin" {
  count      = 1
  account_id = local.access_account
  name       = "AIOStreams OpenTofu"
  duration   = "8760h"
}

resource "cloudflare_zero_trust_access_application" "aiostreams_admin" {
  count                     = 1
  account_id                = local.access_account
  name                      = "AIOStreams Admin API"
  type                      = "self_hosted"
  domain                    = local.admin_ingress.domain
  app_launcher_visible      = false
  service_auth_401_redirect = true

  policies = [{
    name       = "OpenTofu service token"
    decision   = "non_identity"
    precedence = 1
    include = [{
      service_token = { token_id = cloudflare_zero_trust_access_service_token.aiostreams_admin[0].id }
    }]
  }]
}

resource "cloudflare_dns_record" "aiostreams_admin" {
  count   = var.aiostreams_admin_sidecar_enabled ? 1 : 0
  zone_id = "a5f29bb1bd1d8365ac88bb620d93bf26"
  name    = local.admin_ingress.domain
  type    = "CNAME"
  content = "${local.app_name}_${local.admin_ingress.public_port}.app.runonflux.io"
  proxied = true
  ttl     = 1

  depends_on = [cloudflare_zero_trust_access_application.aiostreams_admin]
}

output "aiostreams_admin_service_credentials" {
  sensitive = true
  value = {
    origin        = "https://${local.admin_ingress.domain}"
    client_id     = cloudflare_zero_trust_access_service_token.aiostreams_admin[0].client_id
    client_secret = cloudflare_zero_trust_access_service_token.aiostreams_admin[0].client_secret
  }
}
