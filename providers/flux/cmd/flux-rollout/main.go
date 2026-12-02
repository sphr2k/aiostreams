package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"regexp"
	"slices"
	"time"

	"github.com/local/terraform-provider-flux/internal/fluxos"
)

type rolloutRequest struct {
	App          string            `json:"app"`
	Nodes        map[string]string `json:"node_tls_fingerprints"`
	Components   []string          `json:"components"`
	Component    string            `json:"component"`
	ConfigDigest string            `json:"configDigest"`
	Before       *snapshot         `json:"before"`
}

type container struct {
	ID     string `json:"id"`
	Digest string `json:"configDigest"`
	Ref    string `json:"ref"`
}

type snapshot struct {
	Hash       string               `json:"specHash"`
	Containers map[string]container `json:"containers"`
}

type deployment struct {
	request rolloutRequest
	node    string
	session string
}

var (
	appName       = regexp.MustCompile(`^[a-zA-Z0-9]{3,32}$`)
	componentName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9-]*$`)
	digest        = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

func (d deployment) snapshot(ctx context.Context) (snapshot, error) {
	app, err := fluxos.PublishedApp(ctx, fluxos.Gateway, d.request.App)
	if err != nil {
		return snapshot{}, err
	}
	out := snapshot{Hash: app.Hash, Containers: make(map[string]container, len(d.request.Components))}
	for _, name := range d.request.Components {
		var result struct {
			ID, Image string
			Config    struct{ Image string }
			State     struct {
				Running bool
				Health  *struct{ Status string }
			}
		}
		path := "/apps/appinspect/flux" + name + "_" + d.request.App
		err := fluxos.Request(ctx, d.node, path, d.session, "", nil, &result)
		if err != nil || !result.State.Running || result.ID == "" || !digest.MatchString(result.Image) ||
			result.Config.Image == "" || (result.State.Health != nil && result.State.Health.Status != "healthy") {
			return snapshot{}, fmt.Errorf("cannot verify running container %s", name)
		}
		out.Containers[name] = container{ID: result.ID, Digest: result.Image, Ref: result.Config.Image}
	}
	return out, nil
}

func (d deployment) check(ctx context.Context, before snapshot) (snapshot, error) {
	current, err := d.snapshot(ctx)
	if err != nil {
		return snapshot{}, err
	}
	if current.Hash != before.Hash {
		return snapshot{}, fmt.Errorf("Flux specification changed during promotion")
	}
	for name, old := range before.Containers {
		running := current.Containers[name]
		if name != d.request.Component && running != old {
			return snapshot{}, fmt.Errorf("sibling container %s changed during promotion", name)
		}
		if running.Ref != old.Ref {
			return snapshot{}, fmt.Errorf("image reference for %s changed during promotion", name)
		}
	}
	return current, nil
}

func (d deployment) redeploy(ctx context.Context) (snapshot, error) {
	before := d.request.Before
	if before == nil || !digest.MatchString(d.request.ConfigDigest) ||
		len(before.Containers) != len(d.request.Components) || !slices.Contains(d.request.Components, d.request.Component) {
		return snapshot{}, fmt.Errorf("redeploy requires an inspected snapshot, component, and config digest")
	}
	for _, name := range d.request.Components {
		if before.Containers[name].ID == "" {
			return snapshot{}, fmt.Errorf("snapshot does not include %s", name)
		}
	}
	current, err := d.check(ctx, *before)
	if err != nil {
		return snapshot{}, err
	}
	target := d.request.Component
	if current.Containers[target].Digest == d.request.ConfigDigest {
		return current, nil
	}
	if current.Containers[target] != before.Containers[target] {
		return snapshot{}, fmt.Errorf("target container changed before redeploy")
	}

	path := "/apps/redeploycomponent/" + d.request.App + "/" + target + "/false"
	// FluxOS can return a streamed response. Verify the actual container
	// instead of treating the initial response as proof of deployment.
	triggerErr := fluxos.Request(ctx, d.node, path, d.session, "", nil, nil)
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		current, err := d.check(ctx, *before)
		if err == nil && current.Containers[target].ID != before.Containers[target].ID &&
			current.Containers[target].Digest == d.request.ConfigDigest {
			return current, nil
		}
		select {
		case <-ctx.Done():
			return snapshot{}, fmt.Errorf("target digest could not be verified after redeploy (trigger: %v, verification: %v)", triggerErr, err)
		case <-ticker.C:
		}
	}
}

func run() error {
	if len(os.Args) != 2 || (os.Args[1] != "inspect" && os.Args[1] != "redeploy") {
		return fmt.Errorf("usage: flux-rollout inspect|redeploy < request.json")
	}
	var request rolloutRequest
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 64<<10)).Decode(&request); err != nil {
		return fmt.Errorf("invalid rollout request")
	}
	if !appName.MatchString(request.App) || len(request.Components) == 0 {
		return fmt.Errorf("invalid Flux app or missing component list")
	}
	for _, component := range request.Components {
		if !componentName.MatchString(component) {
			return fmt.Errorf("invalid Flux component name")
		}
	}
	trust, err := fluxos.NewNodeTrust(request.Nodes)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(fluxos.WithNodeTrust(context.Background(), trust), 4*time.Minute)
	defer cancel()
	nodes, err := fluxos.Locations(ctx, fluxos.Gateway, request.App)
	if err != nil || len(nodes) != 1 {
		return fmt.Errorf("the rollout target must have exactly one running Flux node")
	}
	endpoint, err := url.Parse(nodes[0])
	if err != nil {
		return err
	}
	if _, pinned := trust[endpoint.Host]; !pinned {
		return fmt.Errorf("running Flux node has no trusted TLS fingerprint")
	}

	owner, err := fluxos.LoadIdentity(os.Getenv("FLUX_ID_PRIVATE_KEY"))
	if err != nil {
		return err
	}
	app, err := fluxos.PublishedApp(ctx, fluxos.Gateway, request.App)
	if err != nil {
		return err
	}
	if app.Owner != owner.Address {
		return fmt.Errorf("configured Flux key is not the deployment owner")
	}
	session, err := owner.Session()
	if err != nil {
		return err
	}

	d := deployment{request: request, node: nodes[0], session: session}
	var result snapshot
	if os.Args[1] == "redeploy" {
		result, err = d.redeploy(ctx)
	} else {
		result, err = d.snapshot(ctx)
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
