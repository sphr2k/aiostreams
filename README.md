# AIOStreams on FluxCloud

OpenTofu manages the AIOStreams, Trakt and Caddy containers on FluxCloud,
Cloudflare DNS, and the managed presets in the Jan and Menno profiles. Doppler
supplies credentials, R2 stores OpenTofu state, and Turso stores application
data and Trakt sessions.

- [Deployment and operations](tofu/README.md)
- [Service and profile declarations](tofu/main.tf)
- [AIOStreams provider](providers/aiostreams/) and [Flux provider](providers/flux/)
- [Trakt tracker and OAuth setup](addons/trakt-watch-state/README.md)
- [AIOStreams runtime overlays](overlays/aiostreams/README.md)
- [Admin sidecar](services/aiostreams-admin/)

AIOStreams is served at `https://streams.janw.eu`. The tracker is served at
`https://trakt.streams.janw.eu`.
