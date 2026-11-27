variable "newznab_config_path" {
  type    = string
  default = "/tmp/config"
}

locals {
  profile_formatter = {
    id = "custom"
    definitions = {
      custom = {
        name        = "{?{stream.resolution} · ?}{stream.quality::exists[\"{stream.quality}\"||\"Usenet\"]}{? · {stream.releaseGroup}?}"
        description = "{stream.size::>0[\"{stream.size::sbytes}\"||\"\"]}{? · {stream.encode}?}{? · {stream.audioTags::join(\" / \")}?}{? {stream.audioChannels::join(\" / \")}?}\n{?{stream.languages::join(\" / \")}?}{? · {stream.age}?}\n{?{stream.message}?}\n{?{stream.filename}?}"
      }
    }
  }

  profiles = {
    jan = {
      preferredResolutions = ["2160p", "1440p", "1080p", "720p"]
      preferredAudioTags   = ["Atmos"]
      preferredVisualTags  = ["DV"]
      preferredLanguages   = ["German", "English"]
      sortCriteria = {
        global = [for key in ["visualTag", "audioTag", "resolution", "language", "cached"] : { key = key, direction = "desc" }]
      }
    }
    menno = {
      requiredResolutions  = ["1080p", "720p", "576p", "480p", "360p", "240p", "144p"]
      preferredResolutions = ["1080p", "720p", "576p", "480p", "360p", "240p", "144p"]
      preferredLanguages   = ["English", "German"]
      sortCriteria = {
        global = [for key in ["language", "resolution", "cached"] : { key = key, direction = "desc" }]
      }
    }
  }
}

resource "terraform_data" "profile" {
  for_each = local.profiles

  triggers_replace = {
    profile    = sha256(jsonencode(merge(each.value, { formatter = local.profile_formatter })))
    script     = filesha256("${path.module}/../scripts/sync-profile.mjs")
    connection = nonsensitive(sha256(jsonencode([var.aiostreams_auth, file(var.newznab_config_path)])))
  }

  provisioner "local-exec" {
    command     = "node scripts/sync-profile.mjs ${each.key}"
    working_dir = "${path.module}/.."
    environment = {
      PROFILE_SETTINGS = jsonencode(merge(each.value, { formatter = local.profile_formatter }))
      AIOSTREAMS_AUTH  = var.aiostreams_auth
      NEWZNAB_CONFIG   = abspath(var.newznab_config_path)
      BASE_URL         = scaleway_container.aiostreams.environment_variables.BASE_URL
    }
  }
}
