# TODO

- [ ] Revisit a dedicated Flux component for the Admin API if it needs its own
  resource limits. The Admin API is supervised by Pebble in the AIOStreams image.
  - On 2026-12-02 Flux quoted USD 0.99 for the four-component update, including
    with the same total CPU, RAM and disk. The approved update budget is USD 0.
    The implementation is prepared on [codex/dedicated-admin-sidecar](https://github.com/sphr2k/aiostreams/tree/codex/dedicated-admin-sidecar).
  - Keep the existing Access policy and admin hostname. Bind the sidecar only
    to the stack network and route to it from Caddy.
  - Verify that OpenTofu can reach the settings and Usenet APIs through Access,
    that the direct admin origin rejects requests without a valid token, and
    that the public password login stays blocked.
  - Check the Flux quote before applying a change to the component count.
