package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/local/terraform-provider-flux/internal/validators"
)

// appResource preserves the legacy state schema for destroy=false migrations.
type appResource struct{}

func NewAppResource() resource.Resource { return appResource{} }

func (appResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_app"
}

func (appResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{Computed: true},
			"name": schema.StringAttribute{
				Required:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"spec_json":         schema.StringAttribute{Required: true, Validators: []validator.String{validators.IsValidJSON()}},
			"settings_json":     schema.StringAttribute{Required: true, Validators: []validator.String{validators.IsValidJSON()}},
			"keep_on_destroy":   schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true)},
			"status":            schema.StringAttribute{Computed: true},
			"active_hash":       schema.StringAttribute{Computed: true},
			"pending_hash":      schema.StringAttribute{Computed: true},
			"pending_intent":    schema.StringAttribute{Computed: true},
			"pending_timestamp": schema.Int64Attribute{Computed: true},
			"price_usd":         schema.Float64Attribute{Computed: true},
			"height":            schema.Int64Attribute{Computed: true},
			"expires_at_block":  schema.Int64Attribute{Computed: true},
			"running_instances": schema.Int64Attribute{Computed: true},
		},
	}
}

func (appResource) Read(_ context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	resp.State = req.State
}

func (appResource) Create(_ context.Context, _ resource.CreateRequest, resp *resource.CreateResponse) {
	resp.Diagnostics.AddError("Legacy Flux resource", "Use flux_service.")
}

func (appResource) Update(_ context.Context, _ resource.UpdateRequest, resp *resource.UpdateResponse) {
	resp.Diagnostics.AddError("Legacy Flux resource", "Use flux_service.")
}

func (appResource) Delete(_ context.Context, _ resource.DeleteRequest, resp *resource.DeleteResponse) {
	resp.Diagnostics.AddError("Legacy Flux resource", "Migrate with a removed block and destroy=false.")
}
