resource "aiostreams_profile_formatter" "stream_name" {
  for_each = { for name, profile in local.managed_profiles : name => profile if try(profile.manage_stream_formatter, false) }

  base_url      = local.app_origin
  profile       = each.key
  name_template = "{?{stream.resolution} · ?}{stream.quality::exists[\"{stream.quality}\"||\"Stream\"]}{? · {stream.visualTags::join(' / ')}?}{? · {stream.audioTags::join(' / ')}?}{? · {stream.languageCodes::join(' / ')}?}{? · {stream.releaseGroup}?}"

  depends_on = [cloudflare_dns_record.stream]
}
