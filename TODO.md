# TODO

- [ ] Move the AIOStreams admin sidecar out of the Caddy container into a fourth
  Flux component. The shared container is a temporary workaround to keep the
  current rollout within Flux's free-update rules.
  - The four-component update was quoted at USD 0.99. The current budget is USD 0.
  - Keep the existing Access policy and admin hostname. Bind the sidecar only
    to the stack network and route to it from Caddy.
  - Verify that OpenTofu can reach the settings and Usenet APIs through Access,
    that the direct admin origin rejects requests without a valid token, and
    that the public password login stays blocked.
  - Check the Flux quote before applying a change to the component count.
