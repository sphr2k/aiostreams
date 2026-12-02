import {
  to = flux_service.stream
  id = "aiostreams14"
}

removed {
  from = flux_app.stream
  lifecycle {
    destroy = false
  }
}

removed {
  from = terraform_data.trakt_profile
  lifecycle {
    destroy = false
  }
}

removed {
  from = terraform_data.newznab_profile
  lifecycle {
    destroy = false
  }
}

moved {
  from = aiostreams_profile_subtitle_mode.playback
  to   = aiostreams_profile_playback_settings.playback
}

moved {
  from = aiostreams_profile_preset.trakt
  to   = aiostreams_profile_preset.trakt["jan"]
}
