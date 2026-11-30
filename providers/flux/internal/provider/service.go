package provider

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"

	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/hashicorp/terraform-plugin-framework-validators/float64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/local/terraform-provider-flux/internal/fluxos"
)

type serviceBackend struct {
	gateway, journalEndpoint, journalBucket string
	trust                                   fluxos.NodeTrust
}
type serviceResource struct{ backend serviceBackend }

func (r *serviceResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	if req.ProviderData == nil {
		return
	}
	backend, ok := req.ProviderData.(serviceBackend)
	if !ok {
		resp.Diagnostics.AddError("Invalid provider configuration", "Missing Flux service backend.")
		return
	}
	r.backend = backend
}

type containerConfig struct {
	Name            types.String  `tfsdk:"name"`
	Description     types.String  `tfsdk:"description"`
	Image           types.String  `tfsdk:"image"`
	CPU             types.Float64 `tfsdk:"cpu"`
	Memory          types.Int64   `tfsdk:"memory_mb"`
	Disk            types.Int64   `tfsdk:"disk_gb"`
	Data            types.String  `tfsdk:"data_path"`
	Ports           types.List    `tfsdk:"ports"`
	Command         types.List    `tfsdk:"command"`
	Environment     types.Map     `tfsdk:"environment"`
	Secrets         types.Map     `tfsdk:"secrets"`
	SecretValues    types.Map     `tfsdk:"secret_values"`
	JSONEnvironment types.Map     `tfsdk:"json_environment"`
}

type serviceState struct {
	Name               types.String  `tfsdk:"name"`
	Description        types.String  `tfsdk:"description"`
	Instances          types.Int64   `tfsdk:"instances"`
	Term               types.Int64   `tfsdk:"term_blocks"`
	Regions            types.List    `tfsdk:"regions"`
	Containers         types.List    `tfsdk:"containers"`
	ActiveHash         types.String  `tfsdk:"active_hash"`
	Running            types.Int64   `tfsdk:"running_instances"`
	Expires            types.Int64   `tfsdk:"expires_at_block"`
	Observed           types.String  `tfsdk:"observed"`
	InitialTerm        types.Int64   `tfsdk:"initial_term_blocks"`
	Budget             types.Float64 `tfsdk:"registration_budget_usd"`
	UpdateBudget       types.Float64 `tfsdk:"update_budget_usd"`
	DeletionPolicy     types.String  `tfsdk:"deletion_policy"`
	DesiredRevision    types.String  `tfsdk:"desired_revision"`
	AbandonPendingHash types.String  `tfsdk:"abandon_pending_hash"`
}

type portConfig struct {
	Public    types.Int64  `tfsdk:"public_port"`
	Container types.Int64  `tfsdk:"container_port"`
	Domain    types.String `tfsdk:"domain"`
}

func (serviceResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_service"
}

func (serviceResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{Attributes: map[string]schema.Attribute{
		"name":                    schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		"description":             schema.StringAttribute{Required: true},
		"instances":               schema.Int64Attribute{Required: true},
		"term_blocks":             schema.Int64Attribute{Optional: true, DeprecationMessage: "Use initial_term_blocks."},
		"initial_term_blocks":     schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(40320), Description: "Term used only when the service is first registered."},
		"registration_budget_usd": schema.Float64Attribute{Optional: true, Description: "Maximum registration quote. Payment is completed externally."},
		"update_budget_usd":       schema.Float64Attribute{Optional: true, Description: "Maximum quote for an in-place update. Omit or set to zero to allow only free updates. Payment is completed externally.", Validators: []validator.Float64{float64validator.AtLeast(0)}},
		"deletion_policy":         schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("retain"), Validators: []validator.String{stringvalidator.OneOf("retain", "expire")}},
		"regions":                 schema.ListAttribute{Required: true, ElementType: types.StringType},
		"active_hash":             schema.StringAttribute{Computed: true},
		"running_instances":       schema.Int64Attribute{Computed: true},
		"expires_at_block":        schema.Int64Attribute{Computed: true},
		"desired_revision":        schema.StringAttribute{Computed: true, Sensitive: true},
		"abandon_pending_hash":    schema.StringAttribute{Optional: true, Description: "Explicitly abandon this expired hash after confirming it is unpaid. Visible operations cannot be abandoned."},
		"observed":                schema.StringAttribute{Computed: true},
		"containers": schema.ListNestedAttribute{Required: true, NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
			"name":             schema.StringAttribute{Required: true},
			"description":      schema.StringAttribute{Required: true},
			"image":            schema.StringAttribute{Required: true},
			"cpu":              schema.Float64Attribute{Required: true},
			"memory_mb":        schema.Int64Attribute{Required: true},
			"disk_gb":          schema.Int64Attribute{Required: true},
			"data_path":        schema.StringAttribute{Required: true},
			"environment":      schema.MapAttribute{Optional: true, ElementType: types.StringType},
			"json_environment": schema.MapAttribute{Optional: true, ElementType: types.StringType, DeprecationMessage: "Use secret_values."},
			"secret_values":    schema.MapAttribute{Optional: true, Sensitive: true, ElementType: types.StringType},
			"secrets":          schema.MapAttribute{Optional: true, ElementType: types.StringType},
			"command":          schema.ListAttribute{Optional: true, ElementType: types.StringType},
			"ports": schema.ListNestedAttribute{Optional: true, NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
				"public_port":    schema.Int64Attribute{Required: true},
				"container_port": schema.Int64Attribute{Required: true},
				"domain":         schema.StringAttribute{Optional: true},
			}}},
		}}},
	}}
}

func (state serviceState) specification(ctx context.Context, d *diag.Diagnostics) (fluxos.Specification, error) {
	spec := fluxos.Specification{
		Version: 8, Name: state.Name.ValueString(), Description: state.Description.ValueString(),
		Instances: state.Instances.ValueInt64(), Term: state.InitialTerm.ValueInt64(),
		Contacts: []string{}, Regions: []string{}, Nodes: []string{}, Components: []fluxos.Component{},
	}
	if !state.Term.IsNull() {
		spec.Term = state.Term.ValueInt64()
	}
	if !fluxAppName.MatchString(spec.Name) || spec.Instances < 1 || spec.Term < 22000 || spec.Term > 1056000 {
		return spec, fmt.Errorf("invalid service name, instance count or subscription term")
	}
	d.Append(state.Regions.ElementsAs(ctx, &spec.Regions, false)...)
	var containers []containerConfig
	d.Append(state.Containers.ElementsAs(ctx, &containers, false)...)
	for _, c := range containers {
		component := fluxos.Component{
			Name: c.Name.ValueString(), Description: c.Description.ValueString(), Image: c.Image.ValueString(),
			CPU: c.CPU.ValueFloat64(), RAM: c.Memory.ValueInt64(), Disk: c.Disk.ValueInt64(), Volume: c.Data.ValueString(),
			Env: []string{}, Commands: []string{}, Ports: []int64{}, ContainerPorts: []int64{}, Domains: []string{},
		}
		env, secrets := map[string]string{}, map[string]string{}
		if !c.Environment.IsNull() {
			d.Append(c.Environment.ElementsAs(ctx, &env, false)...)
		}
		if !c.Secrets.IsNull() {
			d.Append(c.Secrets.ElementsAs(ctx, &secrets, false)...)
		}
		for key, ref := range secrets {
			value := os.Getenv(ref)
			if value == "" {
				return spec, fmt.Errorf("missing environment secret %s", ref)
			}
			if _, duplicate := env[key]; duplicate {
				return spec, fmt.Errorf("duplicate environment entry %s", key)
			}
			env[key] = value
		}
		rawSecrets := map[string]string{}
		if !c.SecretValues.IsNull() {
			d.Append(c.SecretValues.ElementsAs(ctx, &rawSecrets, false)...)
		}
		for key, value := range rawSecrets {
			if _, duplicate := env[key]; duplicate {
				return spec, fmt.Errorf("duplicate environment entry %s", key)
			}
			env[key] = value
		}

		for key, value := range env {
			component.Env = append(component.Env, key+"="+value)
		}
		slices.Sort(component.Env)
		if !c.Command.IsNull() {
			d.Append(c.Command.ElementsAs(ctx, &component.Commands, false)...)
		}
		var ports []portConfig
		if !c.Ports.IsNull() {
			d.Append(c.Ports.ElementsAs(ctx, &ports, false)...)
		}
		for _, p := range ports {
			component.Ports = append(component.Ports, p.Public.ValueInt64())
			component.ContainerPorts = append(component.ContainerPorts, p.Container.ValueInt64())
			component.Domains = append(component.Domains, p.Domain.ValueString())
		}
		spec.Components = append(spec.Components, component)
	}
	return spec, nil
}

func revision(spec fluxos.Specification) (string, error) {
	raw, err := fluxos.JSON(spec)
	if err != nil {
		return "", err
	}
	hash := sha256.Sum256(raw)
	return hex.EncodeToString(hash[:]), nil
}

func (state *serviceState) checkRevision(target fluxos.Specification, operation string) error {
	expected, err := revision(target)
	if err != nil {
		return err
	}
	if operation != "read" && !state.DesiredRevision.IsUnknown() && !state.DesiredRevision.IsNull() && state.DesiredRevision.ValueString() != expected {
		return fmt.Errorf("Flux inputs changed after planning; make a new plan")
	}
	state.DesiredRevision = types.StringValue(expected)
	return nil
}

func currentService(ctx context.Context, gateway, name string, owner fluxos.Identity, session string) (fluxos.Published, []string, error) {
	live, err := fluxos.PublishedApp(ctx, gateway, name)
	if err != nil {
		return live, nil, err
	}
	if live.Owner != owner.Address {
		return live, nil, fmt.Errorf("Flux owner credential does not match the service")
	}
	locations, err := fluxos.Locations(ctx, gateway, name)
	if err != nil {
		return live, nil, err
	}
	for _, node := range append([]string{gateway}, locations...) {
		if details, err := fluxos.Read(ctx, node, session, live); err == nil {
			return details, locations, nil
		}
	}
	return live, nil, fmt.Errorf("could not read the private Flux specification over verified HTTPS")
}

func serviceDifferences(target fluxos.Specification, live fluxos.Published) []string {
	target.Owner = live.Owner
	target.Term = live.Term
	target.Contacts = live.Contacts
	live.Components = canonicalEnvironment(live.Components)
	target.Components = canonicalEnvironment(target.Components)
	liveFeatures, targetFeatures := live.Specification, target
	var differences []string
	if len(target.Components) != len(live.Components) {
		differences = append(differences, "containers")
	} else {
		for i, component := range target.Components {
			current := live.Components[i]
			prefix := "containers." + component.Name + "."
			if !slices.Equal(component.Env, current.Env) {
				left, right := map[string]string{}, map[string]string{}
				for _, line := range component.Env {
					k, v, _ := strings.Cut(line, "=")
					left[k] = v
				}
				for _, line := range current.Env {
					k, v, _ := strings.Cut(line, "=")
					right[k] = v
				}
				for k, v := range left {
					if right[k] != v {
						differences = append(differences, prefix+"environment."+k)
					}
				}
				for k := range right {
					if _, ok := left[k]; !ok {
						differences = append(differences, prefix+"environment."+k)
					}
				}
			}
			component.Env, current.Env = nil, nil
			differences = append(differences, differentFields(prefix, component, current)...)
		}
	}
	liveFeatures.Components = nil
	targetFeatures.Components = nil
	return append(differences, differentFields("", targetFeatures, liveFeatures)...)
}

func canonicalEnvironment(components []fluxos.Component) []fluxos.Component {
	out := slices.Clone(components)
	for i := range out {
		out[i].Env = slices.Clone(out[i].Env)
		for j, line := range out[i].Env {
			key, value, _ := strings.Cut(line, "=")
			value = strings.TrimSpace(value)
			if value == "" || (value[0] != '[' && value[0] != '{') {
				continue
			}
			var decoded any
			if json.Unmarshal([]byte(value), &decoded) == nil {
				raw, _ := fluxos.JSON(decoded)
				out[i].Env[j] = key + "=" + string(raw)
			}
		}
		slices.Sort(out[i].Env)
	}
	return out
}

func (serviceResource) ValidateConfig(ctx context.Context, req resource.ValidateConfigRequest, resp *resource.ValidateConfigResponse) {
	var configured serviceState
	resp.Diagnostics.Append(req.Config.Get(ctx, &configured)...)
	if resp.Diagnostics.HasError() || configured.Containers.IsNull() || configured.Containers.IsUnknown() {
		return
	}
	for index, item := range configured.Containers.Elements() {
		container, ok := item.(types.Object)
		if !ok || container.IsNull() || container.IsUnknown() {
			continue
		}
		legacy := container.Attributes()["json_environment"]
		if legacy != nil && !legacy.IsNull() {
			resp.Diagnostics.AddAttributeError(path.Root("containers").AtListIndex(index).AtName("json_environment"),
				"Unsupported legacy environment field", "Configure secret_values or environment.")
		}
	}
}

func differentFields(prefix string, expected, actual any) []string {
	x, y := reflect.ValueOf(expected), reflect.ValueOf(actual)
	var fields []string
	for i := 0; i < x.NumField(); i++ {
		if !reflect.DeepEqual(x.Field(i).Interface(), y.Field(i).Interface()) {
			fields = append(fields, prefix+x.Type().Field(i).Name)
		}
	}
	return fields
}

type operationRecord struct {
	Previous   string
	Intent     string
	Submission fluxos.Submission
	QuoteUSD   float64
	RemovedEnv map[string][]string
	Recreate   []string
}

func removedEnvironment(actual, desired []fluxos.Component) map[string][]string {
	removed := map[string][]string{}
	for _, target := range desired {
		keys := map[string]bool{}
		for _, line := range target.Env {
			key, _, _ := strings.Cut(line, "=")
			keys[key] = true
		}
		for _, old := range actual {
			if old.Name != target.Name {
				continue
			}
			for _, line := range old.Env {
				key, _, _ := strings.Cut(line, "=")
				if !keys[key] {
					removed[target.Name] = append(removed[target.Name], key)
				}
			}
		}
	}
	return removed
}

func recreationEvidence(actual, desired []fluxos.Component) []string {
	names := []string{}
	for _, target := range desired {
		index := slices.IndexFunc(actual, func(old fluxos.Component) bool { return old.Name == target.Name })
		if index < 0 {
			names = append(names, target.Name)
			continue
		}
		old := actual[index]
		if old.Disk != target.Disk || (len(old.Commands) > 0 && len(target.Commands) == 0) ||
			(old.Volume != "" && target.Volume == "") {
			names = append(names, target.Name)
		}
	}
	return names
}

func runtimeEvidence(ctx context.Context, backend serviceBackend, app fluxos.Published) (fluxos.RuntimeEvidence, error) {
	if backend.journalEndpoint == "" || backend.journalBucket == "" {
		return fluxos.RuntimeEvidence{}, nil
	}
	journal, err := fluxos.NewJournal(backend.journalEndpoint, backend.journalBucket, app.Owner, app.Name)
	if err != nil {
		return fluxos.RuntimeEvidence{}, err
	}
	data, _, err := journal.Load(ctx)
	if err != nil || data == nil {
		return fluxos.RuntimeEvidence{}, err
	}
	var record operationRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return fluxos.RuntimeEvidence{}, fmt.Errorf("cannot decode Flux runtime journal")
	}
	if record.Submission.Hash() != app.Hash {
		return fluxos.RuntimeEvidence{}, nil
	}
	return fluxos.RuntimeEvidence{CreatedAfter: time.UnixMilli(record.Submission.Timestamp), RemovedEnv: record.RemovedEnv, Recreate: record.Recreate}, nil
}

func resumeOperation(record operationRecord, status fluxos.MessageStatus, live fluxos.Published, requested string, now time.Time) (bool, error) {
	hash := record.Submission.Hash()
	if hash == live.Hash || (status.PermanentHeight > 0 && status.PermanentHeight <= live.Height && live.Hash != record.Previous) {
		return false, nil
	}
	if status.PermanentHeight > 0 {
		return false, fmt.Errorf("Flux operation %s is confirmed and awaits publication", hash)
	}
	if status.Temporary {
		if live.Hash != record.Previous {
			return false, fmt.Errorf("pending Flux operation %s conflicts with the current specification", hash)
		}
		return true, nil
	}
	if now.Before(time.UnixMilli(record.Submission.Timestamp).Add(time.Hour)) {
		if live.Hash != record.Previous {
			return false, fmt.Errorf("unresolved Flux operation %s conflicts with the current specification", hash)
		}
		return true, nil
	}
	if requested == hash {
		return false, nil
	}
	return false, fmt.Errorf("expired Flux operation %s must be reconciled or explicitly abandoned with abandon_pending_hash", hash)
}

func (state *serviceState) sync(ctx context.Context, backend serviceBackend, operation string, diags *diag.Diagnostics) error {
	ctx = fluxos.WithNodeTrust(ctx, backend.trust)
	name := state.Name.ValueString()
	if !fluxAppName.MatchString(name) {
		return fmt.Errorf("invalid Flux service name")
	}
	owner, err := fluxos.LoadIdentity(os.Getenv("FLUX_ID_PRIVATE_KEY"))
	if err != nil {
		return err
	}
	session, err := owner.Session()
	if err != nil {
		return err
	}
	live, locations, err := currentService(ctx, backend.gateway, name, owner, session)
	if errors.Is(err, fluxos.ErrAppMissing) && operation == "create" && os.Getenv("FLUX_READ_ONLY") != "1" {
		target, err := state.specification(ctx, diags)
		if err != nil || diags.HasError() {
			return fmt.Errorf("invalid service configuration")
		}
		if err := state.checkRevision(target, operation); err != nil {
			return err
		}
		return state.submitService(ctx, backend, target, live, owner, session, "register")
	}
	if err != nil {
		return err
	}

	state.ActiveHash = types.StringValue(live.Hash)
	state.Expires = types.Int64Value(live.Height + live.Term)
	evidence, err := runtimeEvidence(ctx, backend, live)
	if err != nil {
		return err
	}
	ready := 0
	for _, node := range locations {
		if fluxos.Ready(ctx, node, session, name, live.Components, evidence) == fluxos.Running {
			ready++
		}
	}
	state.Running = types.Int64Value(int64(ready))
	if state.Containers.IsNull() {
		state.Observed = types.StringValue("imported")
		return nil
	}
	target, err := state.specification(ctx, diags)
	if err != nil {
		return err
	}
	if diags.HasError() {
		return fmt.Errorf("invalid container configuration")
	}
	if err := state.checkRevision(target, operation); err != nil {
		return err
	}
	diff := serviceDifferences(target, live)
	if len(diff) == 0 && int64(ready) >= live.Instances {
		state.Observed = types.StringValue("ready")
		return nil
	}
	state.Observed = types.StringValue("drift")
	if operation == "read" {
		return nil
	}
	if os.Getenv("FLUX_READ_ONLY") == "1" {
		return fmt.Errorf("read-only verification differs: specification fields=%v ready_instances=%d/%d", diff, ready, live.Instances)
	}
	if operation == "create" && len(diff) > 0 {
		return fmt.Errorf("Flux service already exists with another specification; import it before modifying it")
	}
	if len(diff) == 0 {
		return state.waitForInstances(ctx, backend, owner, session, live.Hash, evidence)
	}
	return state.submitService(ctx, backend, target, live, owner, session, "update")
}

func (state serviceState) operationBudget(mode string) float64 {
	switch mode {
	case "register":
		return state.Budget.ValueFloat64()
	case "update":
		return state.UpdateBudget.ValueFloat64()
	default:
		return 0
	}
}

func (state *serviceState) submitService(ctx context.Context, backend serviceBackend, target fluxos.Specification, live fluxos.Published, owner fluxos.Identity, session, mode string) error {
	journal, err := fluxos.NewJournal(backend.journalEndpoint, backend.journalBucket, owner.Address, target.Name)
	if err != nil {
		return err
	}
	var pending operationRecord
	raw, etag, err := journal.Load(ctx)
	if err != nil {
		return err
	}
	if raw != nil && json.Unmarshal(raw, &pending) != nil {
		return fmt.Errorf("cannot decode shared Flux operation journal")
	}
	rawDesired, err := fluxos.JSON(struct {
		Target fluxos.Specification
		Mode   string
	}{target, mode})
	if err != nil {
		return err
	}
	digest := sha256.Sum256(rawDesired)
	intent := hex.EncodeToString(digest[:])

	budget := state.operationBudget(mode)

	nodes := fluxos.TrustedNodes(ctx, backend.gateway)
	resume := false
	if raw != nil && pending.Submission.Hash() != live.Hash {
		status, err := fluxos.LookupMessage(ctx, backend.gateway, pending.Submission.Hash())
		if err != nil {
			return err
		}
		resume, err = resumeOperation(pending, status, live, state.AbandonPendingHash.ValueString(), time.Now())
		if err != nil {
			return err
		}
	}
	if resume {
		if pending.Intent != intent {
			return fmt.Errorf("resolve the outstanding Flux update before changing the desired service")
		}
		expectedType := "fluxappupdate"
		if mode == "register" {
			expectedType = "fluxappregister"
		}
		if pending.Submission.Type != expectedType || pending.Submission.Version != 1 ||
			pending.Submission.Signature != owner.Sign(pending.Submission.SigningPayload()) {
			return fmt.Errorf("invalid Flux operation journal")
		}
	} else {
		target.Owner = owner.Address
		switch mode {
		case "register":
			// Keep the requested initial term.
		case "expire":
			target.Contacts = live.Contacts
			target.Term = 120
		default:
			target.Contacts = live.Contacts
			var block int64
			if err := fluxos.Request(ctx, backend.gateway, "/daemon/getblockcount", "", "", nil, &block); err != nil {
				return err
			}
			target.Term = live.Height + live.Term - block
			if block < 1 || target.Term < 1 {
				return fmt.Errorf("cannot determine remaining Flux subscription term")
			}
		}
		pending.RemovedEnv = removedEnvironment(live.Components, target.Components)
		pending.Recreate = recreationEvidence(live.Components, target.Components)
		pending.Previous = live.Hash
		pending.Intent = intent
		pending.Submission, err = fluxos.Prepare(ctx, nodes, target, owner, mode != "register", budget)
		pending.QuoteUSD = pending.Submission.QuoteUSD
		if err != nil {
			return err
		}
		raw, err := json.Marshal(pending)
		if err != nil {
			return err
		}
		if err := journal.Save(ctx, raw, etag); err != nil {
			return err
		}

	}
	if pending.QuoteUSD < 0 || pending.QuoteUSD > budget {
		return fmt.Errorf("pending Flux %s quote of USD %.2f exceeds the configured budget", mode, pending.QuoteUSD)
	}
	hash := pending.Submission.Hash()
	status, err := fluxos.LookupMessage(ctx, backend.gateway, hash)
	if err != nil {
		return err
	}
	if !status.Temporary && status.PermanentHeight == 0 {
		if err := fluxos.Submit(ctx, nodes, session, pending.Submission); err != nil {
			return err
		}
	}
	if pending.QuoteUSD > 0 {
		return fmt.Errorf("Flux %s %s requires external payment of USD %.2f", mode, hash, pending.QuoteUSD)
	}

	wait, cancel := context.WithTimeout(ctx, 12*time.Minute)
	defer cancel()
	for {
		app, _ := fluxos.PublishedApp(wait, backend.gateway, target.Name)
		if app.Hash == hash {
			if mode == "expire" {
				return fmt.Errorf("Flux cancellation is scheduled for block %d; retry after expiry", app.Height+app.Term)
			}
			if err := state.waitForInstances(wait, backend, owner, session, hash, fluxos.RuntimeEvidence{CreatedAfter: time.UnixMilli(pending.Submission.Timestamp), RemovedEnv: pending.RemovedEnv, Recreate: pending.Recreate}); err != nil {
				return err
			}

			return nil
		}

		select {
		case <-wait.Done():
			return fmt.Errorf("waiting for Flux update %s", hash)
		case <-time.After(10 * time.Second):
		}
	}
}

func (state *serviceState) waitForInstances(ctx context.Context, backend serviceBackend, owner fluxos.Identity, session, hash string, evidence fluxos.RuntimeEvidence) error {
	wait, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	name := state.Name.ValueString()
	redeployed := map[string]bool{}
	for attempt := 0; ; attempt++ {
		live, locations, err := currentService(wait, backend.gateway, name, owner, session)
		if err == nil {
			if live.Hash != hash {
				return fmt.Errorf("Flux specification changed while awaiting instance activation")
			}
			target, err := state.specification(wait, &diag.Diagnostics{})
			if err != nil {
				return err
			}
			if diff := serviceDifferences(target, live); len(diff) != 0 {
				return fmt.Errorf("published Flux specification differs in %v", diff)
			}
			var ready int64
			for _, node := range locations {
				readiness := fluxos.Ready(wait, node, session, name, live.Components, evidence)
				if readiness == fluxos.Running {
					ready++
					continue
				}
				// Give Flux a short window to roll automatically. Redeploy a
				// stale instance once, keeping mounted data.
				if readiness == fluxos.Stale && attempt >= 2 && !redeployed[node] {
					redeployed[node] = true
					_ = fluxos.SoftRedeploy(wait, node, session, name)
				}
			}
			if ready >= live.Instances {
				state.ActiveHash = types.StringValue(live.Hash)
				state.Expires = types.Int64Value(live.Height + live.Term)
				state.Running = types.Int64Value(ready)
				state.Observed = types.StringValue("ready")
				return nil
			}
		}
		select {
		case <-wait.Done():
			return fmt.Errorf("Flux specification is published but required instances are not ready")
		case <-time.After(10 * time.Second):
		}
	}
}

func requireReady(state serviceState, err error, resp *diag.Diagnostics) {
	if err != nil {
		resp.AddError("Flux service operation failed", err.Error())
		return
	}
	if state.Observed.ValueString() != "ready" {
		resp.AddError("Flux service is not ready", "Wait for the instance to adopt the active Flux specification.")
	}
}

func (r *serviceResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var state serviceState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := state.sync(ctx, r.backend, "create", &resp.Diagnostics)
	requireReady(state, err, &resp.Diagnostics)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
	}
}

func (r *serviceResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var state serviceState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := state.sync(ctx, r.backend, "update", &resp.Diagnostics)
	requireReady(state, err, &resp.Diagnostics)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
	}
}

func (r *serviceResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state serviceState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := state.sync(ctx, r.backend, "read", &resp.Diagnostics); err != nil {
		if errors.Is(err, fluxos.ErrAppMissing) {
			resp.State.RemoveResource(ctx)
			return
		}
		resp.Diagnostics.AddError("Flux service refresh failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (serviceResource) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, resp *resource.ModifyPlanResponse) {
	if req.Plan.Raw.IsNull() {
		return
	}
	var plan serviceState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() || plan.Containers.IsUnknown() {
		return
	}
	// Nested secret_values can be unknown while a data source is deferred.
	if !plan.Containers.IsNull() {
		for _, item := range plan.Containers.Elements() {
			ctr, ok := item.(types.Object)
			if !ok || ctr.IsUnknown() {
				return
			}
			for _, attr := range ctr.Attributes() {
				if attr.IsUnknown() {
					return
				}
			}
		}
		target, err := plan.specification(ctx, &resp.Diagnostics)
		if err != nil {
			resp.Diagnostics.AddError("Invalid Flux service configuration", err.Error())
			return
		}
		hash, err := revision(target)
		if err != nil {
			resp.Diagnostics.AddError("Cannot fingerprint Flux inputs", err.Error())
			return
		}
		plan.DesiredRevision = types.StringValue(hash)
	}
	if !req.State.Raw.IsNull() {
		var before serviceState
		resp.Diagnostics.Append(req.State.Get(ctx, &before)...)
		if before.Observed.ValueString() == "drift" {
			plan.Observed = types.StringUnknown()
		}
	}
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.Plan.Set(ctx, &plan)...)
	}
}

func (r *serviceResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	ctx = fluxos.WithNodeTrust(ctx, r.backend.trust)
	var state serviceState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() || state.DeletionPolicy.ValueString() != "expire" {
		return
	}
	if os.Getenv("FLUX_READ_ONLY") == "1" {
		resp.Diagnostics.AddError("Read-only mode", "Flux cancellation requires writes.")
		return
	}
	owner, err := fluxos.LoadIdentity(os.Getenv("FLUX_ID_PRIVATE_KEY"))
	if err != nil {
		resp.Diagnostics.AddError("Flux cancellation failed", err.Error())
		return
	}
	session, err := owner.Session()
	if err != nil {
		resp.Diagnostics.AddError("Flux cancellation failed", err.Error())
		return
	}
	live, _, err := currentService(ctx, r.backend.gateway, state.Name.ValueString(), owner, session)
	if errors.Is(err, fluxos.ErrAppMissing) {
		return
	}
	if err == nil {
		if live.Term <= 120 {
			err = fmt.Errorf("Flux cancellation is scheduled for block %d; retry after expiry", live.Height+live.Term)
		} else {
			err = state.submitService(ctx, r.backend, live.Specification, live, owner, session, "expire")
		}
	}
	if err != nil {
		resp.Diagnostics.AddError("Flux cancellation pending or failed", err.Error())
	}
}

func (serviceResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("name"), req, resp)
}
