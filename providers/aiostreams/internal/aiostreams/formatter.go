package aiostreams

import (
	"context"
	"fmt"
	"os"
	"sync"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type profileFormatter struct{}

type formatterState struct {
	BaseURL types.String `tfsdk:"base_url"`
	Profile types.String `tfsdk:"profile"`
	Name    types.String `tfsdk:"name_template"`
}

func (profileFormatter) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_profile_formatter"
}

func (profileFormatter) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		Description: "Manages the stream name template of a profile using the custom formatter. Removing the resource retains the template.",
		Attributes: map[string]schema.Attribute{
			"base_url":      schema.StringAttribute{Required: true, PlanModifiers: replace},
			"profile":       schema.StringAttribute{Required: true, PlanModifiers: replace},
			"name_template": schema.StringAttribute{Required: true},
		},
	}
}

func (s formatterState) profileState() presetState {
	return presetState{BaseURL: s.BaseURL, Profile: s.Profile}
}

func activeCustomTemplate(config object) (object, error) {
	formatter, _ := config["formatter"].(object)
	definitions, _ := formatter["definitions"].(object)
	custom, _ := definitions["custom"].(object)
	if formatter["id"] != "custom" || custom == nil {
		return nil, fmt.Errorf("profile must use a custom formatter")
	}
	if selected, _ := formatter["selectedSaved"].(string); selected != "" {
		return nil, fmt.Errorf("profile uses a saved formatter")
	}
	return custom, nil
}

func (profileFormatter) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state formatterState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	config, _, err := user(ctx, state.profileState(), nil, "")
	if err != nil {
		resp.Diagnostics.AddError("Formatter refresh failed", err.Error())
		return
	}
	custom, err := activeCustomTemplate(config)
	if err != nil {
		resp.Diagnostics.AddError("Formatter refresh failed", err.Error())
		return
	}
	name, _ := custom["name"].(string)
	state.Name = types.StringValue(name)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func applyFormatter(ctx context.Context, state formatterState) error {
	profile := state.profileState()
	lock, _ := profileLocks.LoadOrStore(profile.BaseURL.ValueString()+"/"+profile.Profile.ValueString(), &sync.Mutex{})
	mu := lock.(*sync.Mutex)
	mu.Lock()
	defer mu.Unlock()

	config, revision, err := user(ctx, profile, nil, "")
	if err != nil {
		return err
	}
	custom, err := activeCustomTemplate(config)
	if err != nil {
		return err
	}
	if custom["name"] == state.Name.ValueString() {
		return nil
	}
	if os.Getenv("AIOSTREAMS_READ_ONLY") == "1" {
		return fmt.Errorf("profile formatter differs in read-only mode")
	}
	custom["name"] = state.Name.ValueString()
	if _, _, err := user(ctx, profile, config, revision); err != nil {
		return err
	}
	saved, _, err := user(ctx, profile, nil, "")
	if err != nil {
		return err
	}
	actual, err := activeCustomTemplate(saved)
	if err != nil {
		return err
	}
	if actual["name"] != state.Name.ValueString() {
		return fmt.Errorf("profile API did not persist the name template")
	}
	return nil
}

func (profileFormatter) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var state formatterState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := applyFormatter(ctx, state); err != nil {
		resp.Diagnostics.AddError("Formatter update failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profileFormatter) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var state formatterState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := applyFormatter(ctx, state); err != nil {
		resp.Diagnostics.AddError("Formatter update failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profileFormatter) Delete(context.Context, resource.DeleteRequest, *resource.DeleteResponse) {}
