locals {
  cinemeta_prefix = {
    jan   = "e2de3b0"
    menno = "default-cinemetae3b0"
  }
}

resource "aiostreams_profile_catalogs" "cinemeta" {
  for_each = local.cinemeta_prefix

  base_url = local.app_origin
  profile  = each.key
  catalogs = {
    "movie/${each.value}.top"         = { name = "Beliebte Filme" }
    "series/${each.value}.top"        = { name = "Beliebte Serien" }
    "movie/${each.value}.imdbRating"  = { name = "Empfohlene Filme" }
    "series/${each.value}.imdbRating" = { name = "Empfohlene Serien" }
    "movie/${each.value}.year"        = { enabled = false }
    "series/${each.value}.year"       = { enabled = false }
  }

  depends_on = [aiostreams_profile_preset.newznab, aiostreams_profile_preset.trakt]
}

variable "jan_trakt_list_ids" {
  description = "Numeric IDs of Jan's own Trakt lists to expose. Leave null for all or set [] to disable list catalogs."
  type        = list(number)
  default     = null
}
