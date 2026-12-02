package aiostreams

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type runtimeSetting struct{}

type runtimeSettingState struct {
	BaseURL types.String `tfsdk:"base_url"`
	Key     types.String `tfsdk:"key"`
	Value   types.String `tfsdk:"value_json"`
}

type settingMetadata struct {
	Key, Source                        string
	Value                              json.RawMessage
	Secret, SecretSet, RequiresRestart bool
}

func (runtimeSetting) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_runtime_setting"
}

func (runtimeSetting) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{Attributes: map[string]schema.Attribute{
		"base_url":   schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		"key":        schema.StringAttribute{Required: true, PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
		"value_json": schema.StringAttribute{Required: true, Sensitive: true, Description: "JSON-encoded AIOStreams dashboard setting. AIOStreams masks secrets on read, so only their presence can be refreshed."},
	}}
}

type dashboardSession struct {
	base      *url.URL
	http      *http.Client
	assertion string
}

var dashboardSessions = struct {
	sync.Mutex
	entries map[string]struct {
		session dashboardSession
		expires time.Time
	}
}{entries: make(map[string]struct {
	session dashboardSession
	expires time.Time
})}

var dashboardWrites sync.Mutex

func dashboardLogin(ctx context.Context, origin string) (dashboardSession, error) {
	if adminOrigin := os.Getenv("AIOSTREAMS_ADMIN_ORIGIN"); adminOrigin != "" {
		base, err := parseOrigin(adminOrigin)
		if err != nil {
			return dashboardSession{}, err
		}
		id, secret := os.Getenv("AIOSTREAMS_CF_ACCESS_CLIENT_ID"), os.Getenv("AIOSTREAMS_CF_ACCESS_CLIENT_SECRET")
		if id == "" || secret == "" {
			return dashboardSession{}, fmt.Errorf("AIOStreams Access service credentials are missing")
		}
		return cacheDashboardSession("access:"+base.String()+"|"+id, func() (dashboardSession, error) {
			return accessDashboardLogin(ctx, base, id, secret, client)
		})
	}
	base, err := parseOrigin(origin)
	if err != nil {
		return dashboardSession{}, err
	}
	username := os.Getenv("AIOSTREAMS_ADMIN_USERNAME")
	password := os.Getenv("AIOSTREAMS_ADMIN_PASSWORD")
	if password == "" {
		for _, entry := range strings.Split(os.Getenv("AIOSTREAMS_AUTH"), ",") {
			name, secret, ok := strings.Cut(strings.TrimSpace(entry), ":")
			if ok && (username == "" || username == name) {
				username, password = name, secret
				break
			}
		}
	}
	if username == "" || password == "" {
		return dashboardSession{}, fmt.Errorf("AIOStreams dashboard credentials are missing")
	}
	return cacheDashboardSession("local:"+base.String()+"|"+username, func() (dashboardSession, error) {
		jar, _ := cookiejar.New(nil)
		httpClient := *client
		httpClient.Jar = jar
		session := dashboardSession{base: base, http: &httpClient}
		var login struct{ IsAdmin bool }
		if err := session.request(ctx, http.MethodPost, "/api/v1/auth/login", object{"username": username, "password": password}, &login); err != nil {
			return dashboardSession{}, err
		}
		if !login.IsAdmin {
			return dashboardSession{}, fmt.Errorf("AIOStreams dashboard requires an administrator")
		}
		return session, nil
	})
}

func cacheDashboardSession(key string, login func() (dashboardSession, error)) (dashboardSession, error) {
	dashboardSessions.Lock()
	defer dashboardSessions.Unlock()
	if cached := dashboardSessions.entries[key]; time.Now().Before(cached.expires) {
		return cached.session, nil
	}
	session, err := login()
	if err != nil {
		return dashboardSession{}, err
	}
	dashboardSessions.entries[key] = struct {
		session dashboardSession
		expires time.Time
	}{session, time.Now().Add(time.Minute)}
	return session, nil
}

func accessDashboardLogin(ctx context.Context, access *url.URL, id, secret string, httpClient *http.Client) (dashboardSession, error) {
	if access.Scheme != "https" {
		return dashboardSession{}, fmt.Errorf("the AIOStreams Access origin must use HTTPS")
	}
	endpoint := access.ResolveReference(&url.URL{Path: "/api/v1/dashboard/authorize"})
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return dashboardSession{}, fmt.Errorf("cannot construct the AIOStreams Access request")
	}
	req.Header.Set("CF-Access-Client-Id", id)
	req.Header.Set("CF-Access-Client-Secret", secret)
	res, err := httpClient.Do(req)
	if err != nil {
		return dashboardSession{}, fmt.Errorf("AIOStreams Access request failed")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return dashboardSession{}, fmt.Errorf("AIOStreams Access returned HTTP %d", res.StatusCode)
	}
	var assertion string
	for _, cookie := range res.Cookies() {
		if cookie.Name == "CF_Authorization" {
			assertion = cookie.Value
			break
		}
	}
	var result struct{ Origin string }
	if assertion == "" || json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&result) != nil {
		return dashboardSession{}, fmt.Errorf("AIOStreams Access did not provide an assertion and dashboard origin")
	}
	base, err := parseOrigin(result.Origin)
	if err != nil || base.Scheme != "https" {
		return dashboardSession{}, fmt.Errorf("AIOStreams Access returned an invalid HTTPS dashboard origin")
	}
	return dashboardSession{base: base, http: httpClient, assertion: assertion}, nil
}

func (s dashboardSession) request(ctx context.Context, method, path string, body any, out any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("cannot encode dashboard request")
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, s.base.ResolveReference(&url.URL{Path: path}).String(), reader)
	if err != nil {
		return fmt.Errorf("cannot construct dashboard request")
	}
	req.Header.Set("Origin", s.base.Scheme+"://"+s.base.Host)
	req.Header.Set("Content-Type", "application/json")
	if s.assertion != "" {
		req.Header.Set("Cf-Access-Jwt-Assertion", s.assertion)
	}
	res, err := s.http.Do(req)
	if err != nil {
		return fmt.Errorf("dashboard request failed")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("dashboard %s %s returned HTTP %d", method, path, res.StatusCode)
	}
	var envelope struct {
		Success bool
		Data    json.RawMessage
	}
	if json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(&envelope) != nil ||
		!envelope.Success || json.Unmarshal(envelope.Data, out) != nil {
		return fmt.Errorf("invalid dashboard response")
	}
	return nil
}

const dashboardSettingsPath = "/api/v1/dashboard/settings"
const usenetProvidersPath = "/api/v1/dashboard/usenet/providers"
const usenetProvidersKey = "usenet.providers"

func (s dashboardSession) setting(ctx context.Context, key string) (settingMetadata, error) {
	var data struct{ Keys, Managed []settingMetadata }
	if err := s.request(ctx, http.MethodGet, dashboardSettingsPath, nil, &data); err != nil {
		return settingMetadata{}, err
	}
	for _, entry := range data.Keys {
		if entry.Key == key {
			return entry, nil
		}
	}
	if key == usenetProvidersKey {
		for _, entry := range data.Managed {
			if entry.Key != key {
				continue
			}
			var providers struct{ Providers json.RawMessage }
			if err := s.request(ctx, http.MethodGet, usenetProvidersPath, nil, &providers); err != nil {
				return settingMetadata{}, err
			}
			entry.Value = providers.Providers
			return entry, nil
		}
	}
	return settingMetadata{}, fmt.Errorf("unknown or separately managed dashboard setting %q", key)
}

func settingMatches(setting settingMetadata, want json.RawMessage) bool {
	if setting.Key == usenetProvidersKey {
		var actual, desired []object
		if json.Unmarshal(setting.Value, &actual) != nil || json.Unmarshal(want, &desired) != nil || len(actual) != len(desired) {
			return false
		}
		for i, item := range desired {
			if password, ok := item["password"].(string); ok {
				if (password != "") != (actual[i]["hasPassword"] == true) {
					return false
				}
				delete(item, "password")
			}
			if !contains(actual[i], item) {
				return false
			}
		}
		return true
	}
	if setting.Secret {
		return setting.SecretSet
	}
	var a, b any
	return json.Unmarshal(setting.Value, &a) == nil && json.Unmarshal(want, &b) == nil && contains(object{"value": a}, object{"value": b})
}

func (runtimeSetting) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state runtimeSettingState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	session, err := dashboardLogin(ctx, state.BaseURL.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("AIOStreams dashboard login failed", err.Error())
		return
	}
	current, err := session.setting(ctx, state.Key.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("AIOStreams setting refresh failed", err.Error())
		return
	}
	if current.Source == "default" || current.Secret && !current.SecretSet {
		resp.State.RemoveResource(ctx)
		return
	}
	if !current.Secret && !settingMatches(current, json.RawMessage(state.Value.ValueString())) {
		if current.Key == usenetProvidersKey {
			// The settings API does not return provider passwords.
			resp.State.RemoveResource(ctx)
			return
		}
		state.Value = types.StringValue(string(current.Value))
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func applyRuntimeSetting(ctx context.Context, state runtimeSettingState) error {
	dashboardWrites.Lock()
	defer dashboardWrites.Unlock()
	value := json.RawMessage(state.Value.ValueString())
	if !json.Valid(value) || string(bytes.TrimSpace(value)) == "null" {
		return fmt.Errorf("value_json must contain a non-null JSON value")
	}
	session, err := dashboardLogin(ctx, state.BaseURL.ValueString())
	if err != nil {
		return err
	}
	key := state.Key.ValueString()
	current, err := session.setting(ctx, key)
	if err != nil {
		return err
	}
	if current.Source == "environment" {
		return fmt.Errorf("%s is overridden by a container environment variable", key)
	}
	if current.RequiresRestart {
		return fmt.Errorf("%s requires restart and cannot be managed as a live setting", key)
	}
	if !current.Secret && key != usenetProvidersKey && current.Source != "default" && settingMatches(current, value) {
		return nil
	}
	if os.Getenv("AIOSTREAMS_READ_ONLY") == "1" {
		return fmt.Errorf("setting differs in read-only mode")
	}
	if key == usenetProvidersKey {
		var result struct{ Providers json.RawMessage }
		if err := session.request(ctx, http.MethodPut, usenetProvidersPath, object{"providers": value}, &result); err != nil {
			return err
		}
		if !settingMatches(settingMetadata{Key: key, Value: result.Providers}, value) {
			return fmt.Errorf("dashboard did not persist %s", key)
		}
		return nil
	}
	var result struct {
		Updated         []string
		RequiresRestart bool
	}
	if err := session.request(ctx, http.MethodPatch, dashboardSettingsPath, object{key: value}, &result); err != nil {
		return err
	}
	if len(result.Updated) != 1 || result.Updated[0] != key || result.RequiresRestart {
		return fmt.Errorf("dashboard did not confirm live update of %s", key)
	}
	saved, err := session.setting(ctx, key)
	if err != nil {
		return err
	}
	if saved.Source == "default" || !settingMatches(saved, value) {
		return fmt.Errorf("dashboard did not persist %s", key)
	}
	return nil
}

func (runtimeSetting) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var state runtimeSettingState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := applyRuntimeSetting(ctx, state); err != nil {
		resp.Diagnostics.AddError("AIOStreams setting apply failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (runtimeSetting) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var state runtimeSettingState
	resp.Diagnostics.Append(req.Plan.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := applyRuntimeSetting(ctx, state); err != nil {
		resp.Diagnostics.AddError("AIOStreams setting apply failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (runtimeSetting) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state runtimeSettingState
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	dashboardWrites.Lock()
	defer dashboardWrites.Unlock()
	session, err := dashboardLogin(ctx, state.BaseURL.ValueString())
	if err != nil {
		resp.Diagnostics.AddError("AIOStreams dashboard login failed", err.Error())
		return
	}
	key := state.Key.ValueString()
	current, err := session.setting(ctx, key)
	if err == nil && current.Source == "default" {
		return
	}
	if err == nil && (current.Source == "environment" || current.RequiresRestart || os.Getenv("AIOSTREAMS_READ_ONLY") == "1") {
		err = fmt.Errorf("cannot reset dashboard setting %s", key)
	}
	if err == nil {
		var result struct{ Reset []string }
		err = session.request(ctx, http.MethodPost, dashboardSettingsPath+"/reset", object{"keys": []string{key}}, &result)
		if err == nil && (len(result.Reset) != 1 || result.Reset[0] != key) {
			err = fmt.Errorf("dashboard did not confirm reset of %s", key)
		}
	}
	if err != nil {
		resp.Diagnostics.AddError("AIOStreams setting reset failed", err.Error())
	}
}
