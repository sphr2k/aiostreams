package aiostreams

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
)

type aioProvider struct{ version string }

func New(version string) func() provider.Provider {
	return func() provider.Provider { return aioProvider{version} }
}

func (p aioProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "aiostreams"
	resp.Version = p.version
}

func (aioProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{}
}

func (aioProvider) Configure(context.Context, provider.ConfigureRequest, *provider.ConfigureResponse) {
}

func (aioProvider) Resources(context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		func() resource.Resource { return profilePreset{} },
		func() resource.Resource { return runtimeSetting{} },
		func() resource.Resource { return profileCatalogs{} },
		func() resource.Resource { return profileFormatter{} },
		func() resource.Resource { return profilePlaybackSettings{} },
		func() resource.Resource { return profileStreamPreferences{} },
	}
}

func (aioProvider) DataSources(context.Context) []func() datasource.DataSource { return nil }
