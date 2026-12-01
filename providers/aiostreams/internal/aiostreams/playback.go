package aiostreams

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type profilePlaybackSettings struct{}

type playbackSettingsState struct {
	BaseURL      types.String `tfsdk:"base_url"`
	Profile      types.String `tfsdk:"profile"`
	SubtitleMode types.String `tfsdk:"subtitle_mode"`
}

func (profilePlaybackSettings) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_profile_playback_settings"
}

func (profilePlaybackSettings) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		Description: "Manages the Jellyfin subtitle mode of the named AIOStreams profile. Removing it from state retains the setting.",
		Attributes: map[string]schema.Attribute{
			"base_url":      schema.StringAttribute{Required: true, PlanModifiers: replace},
			"profile":       schema.StringAttribute{Required: true, PlanModifiers: replace},
			"subtitle_mode": schema.StringAttribute{Required: true},
		},
	}
}

// OpenTofu invokes this for the original subtitle-only resource. The move
// renames the state field and does not touch the live Jellyfin settings.
func (profilePlaybackSettings) MoveState(context.Context) []resource.StateMover {
	return []resource.StateMover{{
		SourceSchema: &schema.Schema{Attributes: map[string]schema.Attribute{
			"base_url": schema.StringAttribute{Required: true},
			"profile":  schema.StringAttribute{Required: true},
			"mode":     schema.StringAttribute{Required: true},
		}},
		StateMover: func(ctx context.Context, req resource.MoveStateRequest, resp *resource.MoveStateResponse) {
			// OpenTofu can supply the local provider name for same-provider moves.
			providerMatches := req.SourceProviderAddress == "aiostreams" || strings.HasSuffix(req.SourceProviderAddress, "/local/aiostreams")
			if !providerMatches ||
				req.SourceTypeName != "aiostreams_profile_subtitle_mode" || req.SourceSchemaVersion != 0 {
				return
			}
			if req.SourceState == nil {
				resp.Diagnostics.AddError("Playback state move failed", "The old subtitle settings state could not be decoded.")
				return
			}
			var prior struct {
				BaseURL types.String `tfsdk:"base_url"`
				Profile types.String `tfsdk:"profile"`
				Mode    types.String `tfsdk:"mode"`
			}
			resp.Diagnostics.Append(req.SourceState.Get(ctx, &prior)...)
			if resp.Diagnostics.HasError() {
				return
			}
			resp.Diagnostics.Append(resp.TargetState.Set(ctx, playbackSettingsState{
				BaseURL: prior.BaseURL, Profile: prior.Profile, SubtitleMode: prior.Mode,
			})...)
		},
	}}
}

// Use a dedicated short-lived Jellyfin session. The endpoint merges a partial
// preferences body, so audio, subtitle languages and other fields stay intact.
func (s playbackSettingsState) reconcile(ctx context.Context, write bool) (string, error) {
	want := s.SubtitleMode.ValueString()
	modes := []string{"Default", "Always", "Smart", "OnlyForced", "None"}
	if write && !slices.Contains(modes, want) {
		return "", fmt.Errorf("subtitle_mode must be one of %s", strings.Join(modes, ", "))
	}
	base, err := parseOrigin(s.BaseURL.ValueString())
	if err != nil {
		return "", err
	}
	credentials, err := loadProfileCredentials(s.Profile.ValueString())
	if err != nil {
		return "", err
	}
	var token string
	call := func(method, path string, body object, status int, out any) error {
		var reader io.Reader
		if body != nil {
			data, err := json.Marshal(body)
			if err != nil {
				return err
			}
			reader = bytes.NewReader(data)
		}
		req, err := http.NewRequestWithContext(ctx, method, base.ResolveReference(&url.URL{Path: "/jellyfin" + path}).String(), reader)
		if err != nil {
			return fmt.Errorf("cannot build Jellyfin request")
		}
		req.Header.Set("Origin", base.Scheme+"://"+base.Host)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Emby-Authorization", `MediaBrowser Client="OpenTofu", Device="Provisioning", DeviceId="aiostreams-tofu-subtitles", Version="1"`)
		if token != "" {
			req.Header.Set("X-Emby-Token", token)
		}
		response, err := doProfileRequest(client, req)
		if err != nil {
			return err
		}
		defer response.Body.Close()
		if response.StatusCode != status {
			return fmt.Errorf("Jellyfin %s returned HTTP %d", method, response.StatusCode)
		}
		if out != nil && json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(out) != nil {
			return fmt.Errorf("invalid Jellyfin response")
		}
		return nil
	}
	var session struct {
		AccessToken string
		User        struct{ ID string }
	}
	if err := call(http.MethodPost, "/Users/AuthenticateByName", object{"Username": credentials.UUID, "Pw": credentials.Password}, http.StatusOK, &session); err != nil {
		return "", err
	}
	token = session.AccessToken
	if token != "" {
		defer func() { _ = call(http.MethodPost, "/Sessions/Logout", nil, http.StatusNoContent, nil) }()
	}
	if token == "" || !strings.EqualFold(strings.ReplaceAll(session.User.ID, "-", ""), strings.ReplaceAll(credentials.UUID, "-", "")) {
		return "", fmt.Errorf("Jellyfin returned a mismatched user session")
	}
	path := "/Users/" + session.User.ID + "/Configuration"
	var config struct{ SubtitleMode string }
	if err := call(http.MethodGet, path, nil, http.StatusOK, &config); err != nil {
		return "", err
	}
	if !slices.Contains(modes, config.SubtitleMode) {
		return "", fmt.Errorf("Jellyfin did not provide a supported subtitle mode")
	}
	if !write || config.SubtitleMode == want {
		return config.SubtitleMode, nil
	}
	if os.Getenv("AIOSTREAMS_READ_ONLY") == "1" {
		return "", fmt.Errorf("subtitle mode differs in read-only mode")
	}
	if err := call(http.MethodPost, path, object{"SubtitleMode": want}, http.StatusNoContent, nil); err != nil {
		return "", err
	}
	config.SubtitleMode = ""
	if err := call(http.MethodGet, path, nil, http.StatusOK, &config); err != nil {
		return "", err
	}
	if config.SubtitleMode != want {
		return "", fmt.Errorf("Jellyfin did not persist the subtitle mode")
	}
	return config.SubtitleMode, nil
}

func (profilePlaybackSettings) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state playbackSettingsState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	actual, err := state.reconcile(ctx, false)
	if err != nil {
		resp.Diagnostics.AddError("Subtitle preference refresh failed", err.Error())
		return
	}
	state.SubtitleMode = types.StringValue(actual)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profilePlaybackSettings) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var state playbackSettingsState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if _, err := state.reconcile(ctx, true); err != nil {
		resp.Diagnostics.AddError("Subtitle preference update failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profilePlaybackSettings) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var state playbackSettingsState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if _, err := state.reconcile(ctx, true); err != nil {
		resp.Diagnostics.AddError("Subtitle preference update failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profilePlaybackSettings) Delete(context.Context, resource.DeleteRequest, *resource.DeleteResponse) {
}
