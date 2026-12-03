locals {
  managed_profiles = {
    jan = {
      manage_stream_formatter = true
      newznab                 = true
      aiotv_mediathek         = true
      cinemeta_prefix         = "e2de3b0"
      trakt                   = { list_ids = var.jan_trakt_list_ids }
      stream_preferences = {
        preferred_resolutions = ["2160p", "1440p", "1080p", "720p"]
        preferred_visual_tags = local.hdr_tags
        preferred_audio_tags  = ["Atmos"]
        sort_keys             = ["language", "visualTag", "audioTag", "resolution", "cached"]
      }
    }
    menno = {
      manage_stream_formatter = true
      newznab                 = true
      cinemeta_prefix         = "default-cinemetae3b0"
      stream_preferences = {
        preferred_resolutions = local.hd_resolutions
        required_resolutions  = local.hd_resolutions
        excluded_visual_tags  = local.hdr_tags
        sort_keys             = ["language", "resolution", "cached"]
      }
    }
  }

  hdr_tags       = ["DV", "HDR10+", "HDR10", "HDR", "HLG"]
  hd_resolutions = ["1080p", "720p", "576p", "480p", "360p", "240p", "144p"]
  stream_defaults = {
    preferred_languages = ["German", "English"]
  }

  playback_defaults = {
    subtitle_mode = "OnlyForced"
  }
}

resource "aiostreams_profile_playback_settings" "playback" {
  for_each = local.managed_profiles

  base_url      = local.app_origin
  profile       = each.key
  subtitle_mode = coalesce(try(each.value.subtitle_mode, null), local.playback_defaults.subtitle_mode)

  depends_on = [cloudflare_dns_record.stream]
}

resource "aiostreams_profile_stream_preferences" "stream" {
  for_each = { for name, profile in local.managed_profiles : name => profile.stream_preferences if can(profile.stream_preferences) }

  base_url              = local.app_origin
  profile               = each.key
  preferred_languages   = try(each.value.preferred_languages, local.stream_defaults.preferred_languages)
  preferred_resolutions = try(each.value.preferred_resolutions, null)
  required_resolutions  = try(each.value.required_resolutions, null)
  preferred_visual_tags = try(each.value.preferred_visual_tags, null)
  excluded_visual_tags  = try(each.value.excluded_visual_tags, null)
  preferred_audio_tags  = try(each.value.preferred_audio_tags, null)
  global_sort           = [for key in each.value.sort_keys : { key = key, direction = "desc" }]

  depends_on = [cloudflare_dns_record.stream]
}

resource "aiostreams_profile_preset" "newznab" {
  for_each = { for name, profile in local.managed_profiles : name => profile if try(profile.newznab, false) }

  base_url = local.app_origin
  profile  = each.key
  kind     = "newznab"

  depends_on = [cloudflare_dns_record.stream]
}

resource "aiostreams_profile_preset" "trakt" {
  for_each = { for name, profile in local.managed_profiles : name => profile.trakt if try(profile.trakt != null, false) }

  base_url       = local.app_origin
  profile        = each.key
  kind           = "trakt"
  tracker_origin = local.trakt_origin
  trakt_list_ids = each.value.list_ids

  depends_on = [cloudflare_dns_record.stream]
}

resource "aiostreams_profile_preset" "aiotv_mediathek" {
  for_each = { for name, profile in local.managed_profiles : name => profile if try(profile.aiotv_mediathek, false) }

  base_url     = local.app_origin
  profile      = each.key
  kind         = "aiotv_mediathek"
  manifest_url = "${local.trakt_origin}/addons/public-tv/mediathek/manifest.json"

  depends_on = [cloudflare_dns_record.stream]
}
