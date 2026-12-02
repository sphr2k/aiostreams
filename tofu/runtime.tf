variable "aiostreams_runtime_usenet" {
  description = "Enable after pre-seeding usenet.providers from the existing environment."
  type        = bool
  default     = true
}

resource "aiostreams_runtime_setting" "usenet_providers" {
  count = var.aiostreams_runtime_usenet ? 1 : 0

  base_url   = local.app_origin
  key        = "usenet.providers"
  value_json = jsonencode(local.usenet_providers)

  depends_on = [cloudflare_dns_record.stream, cloudflare_workers_route.aiostreams_admin]
}

variable "aiostreams_runtime_tmdb_api_key" {
  description = "Set after the existing TMDB key has been imported into AIOStreams. Moves TMDB management from Flux to the dashboard API."
  type        = string
  sensitive   = true
  default     = null
}

resource "aiostreams_runtime_setting" "tmdb_api_key" {
  count = nonsensitive(var.aiostreams_runtime_tmdb_api_key != null) ? 1 : 0

  base_url   = local.app_origin
  key        = "metadata.tmdb.apiKey"
  value_json = jsonencode(var.aiostreams_runtime_tmdb_api_key)

  depends_on = [cloudflare_dns_record.stream, cloudflare_workers_route.aiostreams_admin]
}

resource "cloudflare_zero_trust_access_application" "aiostreams_oidc" {
  account_id = "456d2dfa5fb8925920dcfc42d77b3604"
  name       = "AIOStreams OIDC"
  type       = "saas"

  saas_app = {
    auth_type                        = "oidc"
    app_launcher_url                 = "${local.app_origin}/login"
    redirect_uris                    = ["${local.app_origin}/api/v1/auth/oidc/callback"]
    grant_types                      = ["authorization_code_with_pkce"]
    allow_pkce_without_client_secret = true
    scopes                           = ["openid", "email", "profile"]
  }

  policies = [{
    name       = "Jan"
    decision   = "allow"
    precedence = 1
    include    = [{ group = { id = "82a1fdab-d9d4-45ed-a0d2-776786c786e9" } }]
    require    = [{ email = { email = "mail@janwerner.de" } }]
  }]
}

locals {
  oidc_client_id = cloudflare_zero_trust_access_application.aiostreams_oidc.saas_app.client_id
  oidc_settings = {
    "oidc.issuer"             = jsonencode("https://janw.cloudflareaccess.com/cdn-cgi/access/sso/oidc/${local.oidc_client_id}")
    "oidc.clientId"           = jsonencode(local.oidc_client_id)
    "oidc.usernameClaim"      = jsonencode("email")
    "oidc.groupsClaim"        = jsonencode("email")
    "oidc.groupPermissions"   = jsonencode({ "mail@janwerner.de" = "admin" })
    "oidc.linkByUsername"     = jsonencode(false)
    "oidc.defaultPermissions" = jsonencode("")
    "oidc.allowLocalLogin"    = jsonencode(true)
  }
}

resource "aiostreams_runtime_setting" "oidc" {
  for_each = local.oidc_settings

  base_url   = local.app_origin
  key        = each.key
  value_json = each.value

  depends_on = [cloudflare_dns_record.stream, cloudflare_workers_route.aiostreams_admin]
}

resource "aiostreams_runtime_setting" "oidc_enabled" {
  base_url   = local.app_origin
  key        = "oidc.enabled"
  value_json = jsonencode(true)

  depends_on = [aiostreams_runtime_setting.oidc]
}
