locals {
  managed_profiles = {
    jan   = { manage_stream_formatter = true }
    menno = { manage_stream_formatter = true }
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
}
