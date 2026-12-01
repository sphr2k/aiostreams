resource "aiostreams_profile_formatter" "stream_name" {
  for_each = toset(["jan", "menno"])

  base_url      = local.app_origin
  profile       = each.key
  name_template = "{?{stream.resolution} · ?}{stream.quality::exists[\"{stream.quality}\"||\"Stream\"]}{? · {stream.visualTags::join(' / ')}?}{? · {stream.audioTags::join(' / ')}?}{? · {stream.languageCodes::join(' / ')}?}{? · {stream.releaseGroup}?}"
}
