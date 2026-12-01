# Playback defaults for managed AIOStreams profiles

## Desired state

`tofu/profiles.tf` is the registry of AIOStreams profiles managed by OpenTofu.
Each entry names the Doppler credential key `AIOSTREAMS_PROFILE_<NAME>_JSON`
through the existing provider convention. Profiles with `manage_stream_formatter = true` also use the existing
OpenTofu stream name formatter. Opt in only after selecting the custom
formatter on that profile.

Every registered profile inherits `playback_defaults`. A profile can override
a default by setting the same field on its registry entry. The first managed
field is `subtitle_mode`, with `OnlyForced` as the shared default.

For example, to onboard a profile named `lisa`, provision
`AIOSTREAMS_PROFILE_LISA_JSON` in Doppler and add `lisa = {}` to
`managed_profiles`. Use `lisa = { subtitle_mode = "Smart" }` to override the
shared mode. OpenTofu will plan one playback resource per registered profile.

## Provider contract

`aiostreams_profile_playback_settings` reads and writes the authenticated
profile through Jellyfin. It accepts a typed `subtitle_mode` enum. It sends a
partial preferences update, verifies the result, and tracks drift on refresh.
Preferences outside the resource remain editable in clients. Removing a
registry entry releases management and retains the profile's playback settings.

The installed AIOStreams version authorizes preference writes for the signed-in
profile. The registry is explicit, so a server upgrade or a new login cannot
silently add a profile to OpenTofu management. Admin-level discovery and
inherited defaults for profiles nested under an account can be added when the
pinned server version exposes that contract.

## Migration and acceptance

OpenTofu moves the old subtitle-mode resources to their new addresses. The
provider translates `mode` to `subtitle_mode` during the state move. The
migration plan must show both moves and zero remote creates, updates or deletes.
A subsequent refresh must report no changes.
