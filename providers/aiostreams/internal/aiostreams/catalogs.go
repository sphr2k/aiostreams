package aiostreams

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"
)

type profileCatalogs struct{}

type catalogState struct {
	BaseURL  types.String `tfsdk:"base_url"`
	Profile  types.String `tfsdk:"profile"`
	Catalogs types.Map    `tfsdk:"catalogs"`
}

type catalogOverride struct {
	Name    types.String `tfsdk:"name"`
	Enabled types.Bool   `tfsdk:"enabled"`
}

func (profileCatalogs) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_profile_catalogs"
}

func (profileCatalogs) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{Attributes: map[string]schema.Attribute{
		"base_url": schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		"profile":  schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		"catalogs": schema.MapNestedAttribute{
			Required:    true,
			Description: "Catalog overrides keyed by media type and catalog ID separated by a slash.",
			NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
				"name":    schema.StringAttribute{Optional: true},
				"enabled": schema.BoolAttribute{Optional: true},
			}},
		},
	}}
}

func (s catalogState) profileState() presetState {
	return presetState{BaseURL: s.BaseURL, Profile: s.Profile}
}

func (s catalogState) overrides(ctx context.Context) (map[string]object, error) {
	if s.Catalogs.IsNull() {
		return nil, nil
	}
	var values map[string]catalogOverride
	if diags := s.Catalogs.ElementsAs(ctx, &values, false); diags.HasError() {
		return nil, fmt.Errorf("cannot decode catalog overrides")
	}
	result := make(map[string]object, len(values))
	for key, value := range values {
		kind, id, ok := strings.Cut(key, "/")
		if !ok || kind == "" || id == "" {
			return nil, fmt.Errorf("catalog key %q must have the form type/id", key)
		}
		entry := object{}
		if !value.Name.IsNull() {
			entry["name"] = value.Name.ValueString()
		}
		if !value.Enabled.IsNull() {
			entry["enabled"] = value.Enabled.ValueBool()
		}
		if len(entry) == 0 {
			return nil, fmt.Errorf("catalog %q must set name or enabled", key)
		}
		result[key] = entry
	}
	return result, nil
}

func catalogKey(entry object) string {
	id, _ := entry["id"].(string)
	kind, _ := entry["type"].(string)
	return kind + "/" + id
}

func catalogEntries(config object) []any {
	entries, _ := config["catalogModifications"].([]any)
	return entries
}

// Existing modifiers and their order are retained. Removing a declaration
// removes its fields only when they still match the last observed state.
func reconcileCatalogEntries(entries []any, before, want map[string]object) []any {
	result := make([]any, 0, len(entries)+len(want))
	missing := make(map[string]object, len(want))
	for key, override := range want {
		missing[key] = override
	}
	for _, raw := range entries {
		entry, ok := raw.(object)
		if !ok {
			result = append(result, raw)
			continue
		}
		key := catalogKey(entry)
		next, managed := want[key]
		old := before[key]
		if !managed && old == nil {
			result = append(result, raw)
			continue
		}
		entry = merge(entry, next)
		for field, prior := range old {
			if _, kept := next[field]; !kept && contains(entry, object{field: prior}) {
				delete(entry, field)
			}
		}
		if len(entry) > 2 {
			result = append(result, entry)
		}
		delete(missing, key)
	}
	keys := make([]string, 0, len(missing))
	for key := range missing {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		kind, id, _ := strings.Cut(key, "/")
		result = append(result, merge(object{"id": id, "type": kind}, missing[key]))
	}
	return result
}

func updateCatalogs(ctx context.Context, prior, state catalogState) error {
	before, err := prior.overrides(ctx)
	if err != nil {
		return err
	}
	want, err := state.overrides(ctx)
	if err != nil {
		return err
	}
	profile := state.profileState()
	lock, _ := profileLocks.LoadOrStore(profile.BaseURL.ValueString()+"/"+profile.Profile.ValueString(), &sync.Mutex{})
	mu := lock.(*sync.Mutex)
	mu.Lock()
	defer mu.Unlock()

	config, revision, err := user(ctx, profile, nil, "")
	if err != nil {
		return err
	}
	entries := catalogEntries(config)
	next := reconcileCatalogEntries(entries, before, want)
	if contains(object{"catalogs": next}, object{"catalogs": entries}) {
		return nil
	}
	if os.Getenv("AIOSTREAMS_READ_ONLY") == "1" {
		return fmt.Errorf("profile catalog configuration differs in read-only mode")
	}
	config["catalogModifications"] = next
	if _, _, err := user(ctx, profile, config, revision); err != nil {
		return err
	}
	saved, _, err := user(ctx, profile, nil, "")
	if err != nil {
		return err
	}
	actual := catalogEntries(saved)
	if !contains(object{"catalogs": actual}, object{"catalogs": reconcileCatalogEntries(actual, before, want)}) {
		return fmt.Errorf("profile API did not persist the catalog overrides")
	}
	return nil
}

func (profileCatalogs) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state catalogState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	want, err := state.overrides(ctx)
	if err != nil {
		resp.Diagnostics.AddError("Invalid catalog state", err.Error())
		return
	}
	config, _, err := user(ctx, state.profileState(), nil, "")
	if err != nil {
		resp.Diagnostics.AddError("Catalog refresh failed", err.Error())
		return
	}
	actual := make(map[string]catalogOverride)
	for _, raw := range catalogEntries(config) {
		entry, ok := raw.(object)
		if !ok {
			continue
		}
		key := catalogKey(entry)
		fields, managed := want[key]
		if !managed {
			continue
		}
		var override catalogOverride
		if value, ok := entry["name"].(string); ok && fields["name"] != nil {
			override.Name = types.StringValue(value)
		}
		if value, ok := entry["enabled"].(bool); ok && fields["enabled"] != nil {
			override.Enabled = types.BoolValue(value)
		}
		if !override.Name.IsNull() || !override.Enabled.IsNull() {
			actual[key] = override
		}
	}
	value, diags := types.MapValueFrom(ctx, state.Catalogs.ElementType(ctx).(basetypes.ObjectType), actual)
	resp.Diagnostics.Append(diags...)
	if !resp.Diagnostics.HasError() {
		state.Catalogs = value
		resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
	}
}

func (profileCatalogs) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var state catalogState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := updateCatalogs(ctx, catalogState{}, state); err != nil {
		resp.Diagnostics.AddError("Catalog update failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profileCatalogs) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var prior, state catalogState
	resp.Diagnostics.Append(req.State.Get(ctx, &prior)...)
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := updateCatalogs(ctx, prior, state); err != nil {
		resp.Diagnostics.AddError("Catalog update failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profileCatalogs) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var prior catalogState
	resp.Diagnostics.Append(req.State.Get(ctx, &prior)...)
	if resp.Diagnostics.HasError() {
		return
	}
	state := catalogState{BaseURL: prior.BaseURL, Profile: prior.Profile}
	if err := updateCatalogs(ctx, prior, state); err != nil {
		resp.Diagnostics.AddError("Catalog removal failed", err.Error())
	}
}
