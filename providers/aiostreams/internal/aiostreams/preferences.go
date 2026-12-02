package aiostreams

import (
	"context"
	"fmt"
	"os"
	"sync"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type profileStreamPreferences struct{}

type streamPreferencesState struct {
	BaseURL              types.String `tfsdk:"base_url"`
	Profile              types.String `tfsdk:"profile"`
	PreferredLanguages   types.List   `tfsdk:"preferred_languages"`
	PreferredResolutions types.List   `tfsdk:"preferred_resolutions"`
	RequiredResolutions  types.List   `tfsdk:"required_resolutions"`
	PreferredVisualTags  types.List   `tfsdk:"preferred_visual_tags"`
	ExcludedVisualTags   types.List   `tfsdk:"excluded_visual_tags"`
	PreferredAudioTags   types.List   `tfsdk:"preferred_audio_tags"`
	GlobalSort           types.List   `tfsdk:"global_sort"`
}

type streamSortCriterion struct {
	Key       string `tfsdk:"key" json:"key"`
	Direction string `tfsdk:"direction" json:"direction"`
}

var sortCriterionType = types.ObjectType{AttrTypes: map[string]attr.Type{
	"key": types.StringType, "direction": types.StringType,
}}

func (profileStreamPreferences) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_profile_stream_preferences"
}

func (profileStreamPreferences) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	list := schema.ListAttribute{Optional: true, ElementType: types.StringType}
	resp.Schema = schema.Schema{
		Description: "Manages selected stream filters and global sort criteria. Omit a field to leave it unmanaged. An empty list clears the field. Removing the resource retains the settings.",
		Attributes: map[string]schema.Attribute{
			"base_url":              schema.StringAttribute{Required: true, PlanModifiers: replace},
			"profile":               schema.StringAttribute{Required: true, PlanModifiers: replace},
			"preferred_languages":   list,
			"preferred_resolutions": list,
			"required_resolutions":  list,
			"preferred_visual_tags": list,
			"excluded_visual_tags":  list,
			"preferred_audio_tags":  list,
			"global_sort": schema.ListNestedAttribute{
				Optional: true,
				NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
					"key": schema.StringAttribute{Required: true},
					"direction": schema.StringAttribute{Required: true, Validators: []validator.String{
						stringvalidator.OneOf("asc", "desc"),
					}},
				}},
			},
		},
	}
}

func (s *streamPreferencesState) filters() map[string]*types.List {
	return map[string]*types.List{
		"preferredLanguages": &s.PreferredLanguages, "preferredResolutions": &s.PreferredResolutions,
		"requiredResolutions": &s.RequiredResolutions, "preferredVisualTags": &s.PreferredVisualTags,
		"excludedVisualTags": &s.ExcludedVisualTags,
		"preferredAudioTags": &s.PreferredAudioTags,
	}
}

func (s streamPreferencesState) profileState() presetState {
	return presetState{BaseURL: s.BaseURL, Profile: s.Profile}
}

// Only read configured fields. Missing lists and empty lists represent the
// same runtime setting, including when AIOStreams omits an empty value.
func (s *streamPreferencesState) refresh(ctx context.Context, config object) diag.Diagnostics {
	var diagnostics diag.Diagnostics
	for key, field := range s.filters() {
		if field.IsNull() {
			continue
		}
		raw, ok := preferenceList(config[key])
		if !ok {
			diagnostics.AddError("Invalid stream preferences", "Expected a list in "+key+".")
			continue
		}
		var list []string
		for _, element := range raw {
			value, ok := element.(string)
			if !ok {
				diagnostics.AddError("Invalid stream preferences", "Expected strings in "+key+".")
				break
			}
			list = append(list, value)
		}
		if len(list) == 0 {
			list = []string{}
		}
		value, conversion := types.ListValueFrom(ctx, types.StringType, list)
		diagnostics.Append(conversion...)
		*field = value
	}
	if s.GlobalSort.IsNull() {
		return diagnostics
	}
	sort, _ := config["sortCriteria"].(object)
	raw, ok := preferenceList(sort["global"])
	if !ok {
		diagnostics.AddError("Invalid stream preferences", "Expected a list in sortCriteria.global.")
		return diagnostics
	}
	list := make([]streamSortCriterion, 0, len(raw))
	for _, element := range raw {
		criterion, _ := element.(object)
		key, keyOK := criterion["key"].(string)
		direction, directionOK := criterion["direction"].(string)
		if !keyOK || !directionOK {
			diagnostics.AddError("Invalid stream preferences", "Expected a key and direction in each global sort criterion.")
			return diagnostics
		}
		list = append(list, streamSortCriterion{Key: key, Direction: direction})
	}
	value, conversion := types.ListValueFrom(ctx, sortCriterionType, list)
	diagnostics.Append(conversion...)
	s.GlobalSort = value
	return diagnostics
}

func preferenceList(value any) ([]any, bool) {
	if value == nil {
		return nil, true
	}
	list, ok := value.([]any)
	return list, ok
}

// Merge only differences. Preserve other sort groups and any profile fields
// used by independently managed resources.
func (s *streamPreferencesState) patch(ctx context.Context, config object) (bool, diag.Diagnostics) {
	current := *s
	diagnostics := current.refresh(ctx, config)
	if diagnostics.HasError() {
		return false, diagnostics
	}
	changed := false
	currentFilters := current.filters()
	for key, want := range s.filters() {
		if want.Equal(*currentFilters[key]) {
			continue
		}
		list := []string{}
		diagnostics.Append(want.ElementsAs(ctx, &list, false)...)
		config[key] = list
		changed = true
	}
	if !s.GlobalSort.Equal(current.GlobalSort) {
		list := []streamSortCriterion{}
		diagnostics.Append(s.GlobalSort.ElementsAs(ctx, &list, false)...)
		sort, _ := config["sortCriteria"].(object)
		if sort == nil {
			sort = object{}
			config["sortCriteria"] = sort
		}
		sort["global"] = list
		changed = true
	}
	return changed, diagnostics
}

func (s *streamPreferencesState) reconcile(ctx context.Context) (diagnostics diag.Diagnostics) {
	profile := s.profileState()
	lock, _ := profileLocks.LoadOrStore(profile.BaseURL.ValueString()+"/"+profile.Profile.ValueString(), &sync.Mutex{})
	mu := lock.(*sync.Mutex)
	mu.Lock()
	defer mu.Unlock()

	config, revision, err := user(ctx, profile, nil, "")
	if err != nil {
		diagnostics.AddError("Stream preferences read failed", err.Error())
		return diagnostics
	}
	changed, diagnostics := s.patch(ctx, config)
	if diagnostics.HasError() || !changed {
		return diagnostics
	}
	if os.Getenv("AIOSTREAMS_READ_ONLY") == "1" {
		diagnostics.AddError("Stream preferences differ", "Profile writes are disabled in read-only mode.")
		return diagnostics
	}
	if _, _, err := user(ctx, profile, config, revision); err != nil {
		diagnostics.AddError("Stream preferences update failed", err.Error())
		return diagnostics
	}
	saved, _, err := user(ctx, profile, nil, "")
	if err != nil {
		diagnostics.AddError("Stream preferences readback failed", err.Error())
		return diagnostics
	}
	differs, readback := s.patch(ctx, saved)
	diagnostics.Append(readback...)
	if differs {
		diagnostics.AddError("Stream preferences readback failed", fmt.Sprintf("AIOStreams did not persist the requested preferences for %s.", s.Profile.ValueString()))
	}
	return diagnostics
}

func (profileStreamPreferences) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state streamPreferencesState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	config, _, err := user(ctx, state.profileState(), nil, "")
	if err != nil {
		resp.Diagnostics.AddError("Stream preferences refresh failed", err.Error())
		return
	}
	resp.Diagnostics.Append(state.refresh(ctx, config)...)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
	}
}

func (profileStreamPreferences) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var state streamPreferencesState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(state.reconcile(ctx)...)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
	}
}

func (profileStreamPreferences) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var state streamPreferencesState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(state.reconcile(ctx)...)
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
	}
}

func (profileStreamPreferences) Delete(context.Context, resource.DeleteRequest, *resource.DeleteResponse) {
}
