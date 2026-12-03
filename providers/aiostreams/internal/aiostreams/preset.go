package aiostreams

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type profilePreset struct{}

type presetState struct {
	ID            types.String `tfsdk:"id"`
	BaseURL       types.String `tfsdk:"base_url"`
	Profile       types.String `tfsdk:"profile"`
	Kind          types.String `tfsdk:"kind"`
	TraktListIDs  types.List   `tfsdk:"trakt_list_ids"`
	TrackerOrigin types.String `tfsdk:"tracker_origin"`
	ManifestURL   types.String `tfsdk:"manifest_url"`
	Status        types.String `tfsdk:"status"`
	Revision      types.String `tfsdk:"desired_revision"`
}

type object = map[string]any

type presetConfig struct {
	id, kind string
	options  object
	service  object
}

var profileName = regexp.MustCompile(`^[a-z0-9_-]+$`)
var addonKey = regexp.MustCompile(`^[a-zA-Z0-9_-]{32,128}$`)
var profileLocks sync.Map
var client = &http.Client{
	Timeout:       30 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func (profilePreset) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_profile_preset"
}

func (profilePreset) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{Attributes: map[string]schema.Attribute{
		"id":               schema.StringAttribute{Computed: true},
		"desired_revision": schema.StringAttribute{Computed: true, Sensitive: true},
		"status":           schema.StringAttribute{Computed: true},
		"base_url":         schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		"profile":          schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		"kind":             schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}, Description: "newznab, trakt or aiotv_mediathek"},
		"trakt_list_ids":   schema.ListAttribute{Optional: true, ElementType: types.Int64Type, Description: "Own Trakt list IDs to expose. Omit for all lists or use an empty list to turn catalogs off."},
		"tracker_origin":   schema.StringAttribute{Optional: true},
		"manifest_url":     schema.StringAttribute{Optional: true, Description: "HTTPS manifest URL for the AIOTV Mediathek preset."},
	}}
}

func parseOrigin(value string) (*url.URL, error) {
	base, err := url.Parse(value)
	if err != nil || base.Scheme != "https" || base.Hostname() == "" || base.User != nil ||
		(base.Path != "" && base.Path != "/") || base.RawQuery != "" || base.Fragment != "" {
		return nil, fmt.Errorf("expected an HTTPS origin without path, credentials or query")
	}
	return base, nil
}

func desired(state presetState) (presetConfig, error) {
	switch state.Kind.ValueString() {
	case "newznab":
		var value struct {
			Newznab struct {
				APIURL string
				APIKey string
			}
		}
		auth := os.Getenv("AIOSTREAMS_AUTH")
		if json.Unmarshal([]byte(os.Getenv("NEWZNAB_CONFIG_JSON")), &value) != nil ||
			value.Newznab.APIURL == "" || value.Newznab.APIKey == "" || auth == "" {
			return presetConfig{}, fmt.Errorf("missing Newznab configuration in Doppler environment")
		}
		return presetConfig{"imported-newznab", "newznab", object{
			"api":      object{"url": value.Newznab.APIURL, "apiKey": value.Newznab.APIKey},
			"services": []any{"aiostreams"},
		}, object{"aiostreamsAuth": auth}}, nil
	case "trakt":
		origin, err := parseOrigin(state.TrackerOrigin.ValueString())
		if err != nil {
			return presetConfig{}, err
		}
		var keys map[string]string
		err = json.Unmarshal([]byte(os.Getenv("TRAKT_PROFILE_KEYS_JSON")), &keys)
		key := keys[state.Profile.ValueString()]
		if err != nil || !addonKey.MatchString(key) {
			return presetConfig{}, fmt.Errorf("missing valid Trakt key for profile")
		}
		for profile, other := range keys {
			if profile != state.Profile.ValueString() && key == other {
				return presetConfig{}, fmt.Errorf("Trakt add-on keys must be unique by profile")
			}
		}
		path := "/" + key
		resources := []any{"watch_state", "catalog"}
		if !state.TraktListIDs.IsNull() {
			var ids []string
			for _, element := range state.TraktListIDs.Elements() {
				id := element.(types.Int64).ValueInt64()
				if id <= 0 {
					return presetConfig{}, fmt.Errorf("Trakt list IDs must be positive integers")
				}
				ids = append(ids, strconv.FormatInt(id, 10))
			}
			if len(ids) == 0 {
				ids = []string{"off"}
				resources = []any{"watch_state"}
			}
			path += "/lists/" + strings.Join(ids, ",")
		}
		manifest := origin.ResolveReference(&url.URL{Path: path + "/manifest.json"})
		return presetConfig{"trakt-watch-state", "custom", object{
			"name": "Trakt Watch State", "manifestUrl": manifest.String(), "resources": resources,
		}, nil}, nil
	case "aiotv_mediathek":
		manifest, err := url.Parse(state.ManifestURL.ValueString())
		if err != nil || manifest.Scheme != "https" || manifest.Hostname() == "" || manifest.User != nil ||
			manifest.Fragment != "" || !strings.HasSuffix(manifest.Path, "/manifest.json") {
			return presetConfig{}, fmt.Errorf("expected an HTTPS Mediathek manifest URL without credentials or fragment")
		}
		return presetConfig{"aiotv-mediathek", "custom", object{
			"name": "ÖRR Mediatheken", "manifestUrl": manifest.String(), "resultPassthrough": true,
			"formatPassthrough": true, "resources": []any{"catalog", "meta", "stream", "subtitles"},
		}, nil}, nil
	default:
		return presetConfig{}, fmt.Errorf("preset kind must be newznab, trakt or aiotv_mediathek")
	}
}

func user(ctx context.Context, state presetState, config object, revision string) (object, string, error) {
	base, err := parseOrigin(state.BaseURL.ValueString())
	if err != nil {
		return nil, "", err
	}
	credentials, err := loadProfileCredentials(state.Profile.ValueString())
	if err != nil {
		return nil, "", err
	}
	method, endpoint := http.MethodGet, &url.URL{Path: "/api/v1/user", RawQuery: "raw=true"}
	var body io.Reader
	if config != nil {
		if revision == "" {
			return nil, "", fmt.Errorf("profile API does not support conditional writes; deploy profile revision support")
		}
		method, endpoint.RawQuery = http.MethodPut, ""
		raw, err := json.Marshal(object{"config": config})
		if err != nil {
			return nil, "", fmt.Errorf("cannot encode profile")
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, base.ResolveReference(endpoint).String(), body)
	if err != nil {
		return nil, "", fmt.Errorf("cannot construct profile request")
	}
	req.SetBasicAuth(credentials.UUID, credentials.Password)
	req.Header.Set("Origin", base.Scheme+"://"+base.Host)
	req.Header.Set("Content-Type", "application/json")
	if config != nil {
		req.Header.Set("If-Match", revision)
	}
	response, err := doProfileRequest(client, req)
	if err != nil {
		return nil, "", err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusPreconditionFailed {
		return nil, "", fmt.Errorf("profile changed concurrently; create a new plan")
	}
	if response.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("profile API returned HTTP %d", response.StatusCode)
	}
	var result struct{ Data struct{ UserData object } }
	if json.NewDecoder(io.LimitReader(response.Body, 16<<20)).Decode(&result) != nil {
		return nil, "", fmt.Errorf("invalid profile API response")
	}
	if config == nil && result.Data.UserData == nil {
		return nil, "", fmt.Errorf("missing profile configuration")
	}
	return result.Data.UserData, response.Header.Get("X-AIOStreams-Config-Revision"), nil
}

func find(items any, key, id string) (object, int) {
	list, _ := items.([]any)
	for i, value := range list {
		if entry, ok := value.(object); ok && entry[key] == id {
			return entry, i
		}
	}
	return nil, -1
}

func contains(have, want object) bool {
	for key, value := range want {
		a, _ := json.Marshal(have[key])
		b, _ := json.Marshal(value)
		if !bytes.Equal(a, b) {
			return false
		}
	}
	return true
}

func (p presetConfig) matches(config object) bool {
	preset, _ := find(config["presets"], "instanceId", p.id)
	options, _ := preset["options"].(object)
	if preset["type"] != p.kind || preset["enabled"] != true || !contains(options, p.options) {
		return false
	}
	if p.service == nil {
		return true
	}
	svc, _ := find(config["services"], "id", "aiostreams")
	credentials, _ := svc["credentials"].(object)
	return svc["enabled"] == true && contains(credentials, p.service)
}

func merge(have, want object) object {
	result := make(object, len(have)+len(want))
	for key, value := range have {
		result[key] = value
	}
	for key, value := range want {
		result[key] = value
	}
	return result
}

func replace(items any, index int, value object) []any {
	list, _ := items.([]any)
	if index < 0 {
		return append(list, value)
	}
	list[index] = value
	return list
}

func (p presetConfig) update(config object) {
	preset, index := find(config["presets"], "instanceId", p.id)
	options, _ := preset["options"].(object)
	if p.kind == "newznab" {
		options = merge(object{"name": "Treasure Maps"}, options)
	}
	config["presets"] = replace(config["presets"], index, merge(preset, object{
		"instanceId": p.id, "type": p.kind, "enabled": true, "options": merge(options, p.options),
	}))
	if p.service != nil {
		service, index := find(config["services"], "id", "aiostreams")
		credentials, _ := service["credentials"].(object)
		config["services"] = replace(config["services"], index, merge(service, object{
			"id": "aiostreams", "enabled": true, "credentials": merge(credentials, p.service),
		}))
	}
}

func (p presetConfig) revision() types.String {
	raw, _ := json.Marshal([]any{p.id, p.kind, p.options, p.service})
	digest := sha256.Sum256(raw)
	return types.StringValue(hex.EncodeToString(digest[:]))
}

func verifyRevision(state *presetState) error {
	want, err := desired(*state)
	if err != nil {
		return err
	}
	revision := want.revision()
	if !state.Revision.IsNull() && !state.Revision.IsUnknown() && !state.Revision.Equal(revision) {
		return fmt.Errorf("profile inputs changed after planning; make a new plan")
	}
	state.Revision = revision
	return nil
}

func reconcile(ctx context.Context, state presetState, operation string) (bool, error) {
	lock, _ := profileLocks.LoadOrStore(state.BaseURL.ValueString()+"/"+state.Profile.ValueString(), &sync.Mutex{})
	mu := lock.(*sync.Mutex)
	mu.Lock()
	defer mu.Unlock()
	var want presetConfig
	if operation == "delete" {
		switch state.Kind.ValueString() {
		case "newznab":
			want.id = "imported-newznab"
		case "trakt":
			want.id = "trakt-watch-state"
		case "aiotv_mediathek":
			want.id = "aiotv-mediathek"
		default:
			return false, fmt.Errorf("unknown preset kind")
		}
	} else {
		var err error
		want, err = desired(state)
		if err != nil {
			return false, err
		}
	}

	config, revision, err := user(ctx, state, nil, "")
	if err != nil {
		return false, err
	}
	switch operation {
	case "apply":
		if want.matches(config) {
			return true, nil
		}
		want.update(config)
	case "delete":
		_, index := find(config["presets"], "instanceId", want.id)
		if index < 0 {
			return true, nil
		}
		list, _ := config["presets"].([]any)
		config["presets"] = slices.Delete(list, index, index+1)
	}
	if os.Getenv("AIOSTREAMS_READ_ONLY") == "1" {
		return false, fmt.Errorf("profile configuration differs in read-only mode")
	}
	if _, _, err := user(ctx, state, config, revision); err != nil {
		return false, err
	}
	saved, _, err := user(ctx, state, nil, "")
	if err != nil {
		return false, err
	}
	if operation == "delete" {
		_, index := find(saved["presets"], "instanceId", want.id)
		return index < 0, nil
	}
	return want.matches(saved), nil
}

func (profilePreset) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var state presetState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := verifyRevision(&state); err != nil {
		resp.Diagnostics.AddError("Profile inputs changed", err.Error())
		return
	}
	ok, err := reconcile(ctx, state, "apply")
	if err != nil || !ok {
		resp.Diagnostics.AddError("Profile adoption failed", fmt.Sprint(err))
		return
	}
	state.ID = types.StringValue(state.Profile.ValueString() + "/" + state.Kind.ValueString())
	state.Status = types.StringValue("configured")
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profilePreset) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state presetState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	want, err := desired(state)
	if err != nil {
		resp.Diagnostics.AddError("Profile refresh failed", err.Error())
		return
	}
	config, _, err := user(ctx, state, nil, "")
	if err != nil {
		resp.Diagnostics.AddError("Profile refresh failed", err.Error())
		return
	}
	if _, index := find(config["presets"], "instanceId", want.id); index < 0 {
		resp.State.RemoveResource(ctx)
		return
	}
	status := "configured"
	if !want.matches(config) {
		status = "drift"
	}
	state.Status = types.StringValue(status)
	state.Revision = want.revision()
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profilePreset) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, resp *resource.ModifyPlanResponse) {
	if req.Plan.Raw.IsNull() {
		return
	}
	var plan presetState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() || plan.Profile.IsUnknown() || plan.Kind.IsUnknown() || plan.TrackerOrigin.IsUnknown() {
		return
	}
	want, err := desired(plan)
	if err != nil {
		resp.Diagnostics.AddError("Invalid profile inputs", err.Error())
		return
	}
	plan.Revision = want.revision()
	if !req.State.Raw.IsNull() {
		var state presetState
		resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
		if state.Status.ValueString() == "drift" {
			plan.Status = types.StringUnknown()
		}
	}
	if !resp.Diagnostics.HasError() {
		resp.Diagnostics.Append(resp.Plan.Set(ctx, &plan)...)
	}
}

func (profilePreset) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var state presetState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := verifyRevision(&state); err != nil {
		resp.Diagnostics.AddError("Profile inputs changed", err.Error())
		return
	}
	ok, err := reconcile(ctx, state, "apply")
	if err != nil || !ok {
		resp.Diagnostics.AddError("Profile update failed", fmt.Sprint(err))
		return
	}
	state.ID = types.StringValue(state.Profile.ValueString() + "/" + state.Kind.ValueString())
	state.Status = types.StringValue("configured")
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (profilePreset) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state presetState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	ok, err := reconcile(ctx, state, "delete")
	if err != nil || !ok {
		resp.Diagnostics.AddError("Preset removal failed", fmt.Sprint(err))
	}
}
