variable "aiostreams_oidc" {
  description = "Cloudflare Access OIDC client and the claim that matches existing AIOStreams account names."
  type = object({
    issuer         = string
    client_id      = string
    client_secret  = string
    username_claim = string
  })
  sensitive = true
  default   = null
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

  depends_on = [flux_service.stream]
}

locals {
  oidc_settings = var.aiostreams_oidc == null ? {} : {
    "oidc.issuer"             = jsonencode(var.aiostreams_oidc.issuer)
    "oidc.clientId"           = jsonencode(var.aiostreams_oidc.client_id)
    "oidc.clientSecret"       = jsonencode(var.aiostreams_oidc.client_secret)
    "oidc.usernameClaim"      = jsonencode(var.aiostreams_oidc.username_claim)
    "oidc.linkByUsername"     = jsonencode(true)
    "oidc.defaultPermissions" = jsonencode("")
    "oidc.allowLocalLogin"    = jsonencode(true)
  }
}

resource "aiostreams_runtime_setting" "oidc" {
  for_each = toset(nonsensitive(keys(local.oidc_settings)))

  base_url   = local.app_origin
  key        = each.key
  value_json = local.oidc_settings[each.key]
}

resource "aiostreams_runtime_setting" "oidc_enabled" {
  count = nonsensitive(var.aiostreams_oidc != null) ? 1 : 0

  base_url   = local.app_origin
  key        = "oidc.enabled"
  value_json = jsonencode(true)

  depends_on = [aiostreams_runtime_setting.oidc]
}
