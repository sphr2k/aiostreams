package aiostreams

import (
	"context"
	"encoding/json"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestNewznabReconcilePreservesProfile(t *testing.T) {
	preset := presetConfig{"imported-newznab", "newznab", object{"api": object{"url": "https://example.test", "apiKey": "new"}, "services": []any{"aiostreams"}}, object{"aiostreamsAuth": "wanted"}}
	other := object{"instanceId": "trakt-watch-state", "enabled": true, "type": "custom"}
	existing := object{
		"presets":  []any{object{"instanceId": "imported-newznab", "type": "newznab", "enabled": true, "options": object{"name": "Existing label", "api": object{"apiKey": "old"}}}, other},
		"services": []any{object{"id": "aiostreams", "enabled": true, "credentials": object{"other": "keep", "aiostreamsAuth": "wanted"}}},
	}
	if preset.matches(existing) {
		t.Fatal("key rotation must be detected as drift")
	}
	preset.update(existing)
	if !preset.matches(existing) {
		t.Fatal("updated configuration does not match desired state")
	}
	preserved, index := find(existing["presets"], "instanceId", "trakt-watch-state")
	if index != 1 || preserved["enabled"] != true {
		t.Fatal("unmanaged Trakt preset changed")
	}
	newznab, _ := find(existing["presets"], "instanceId", "imported-newznab")
	if newznab["options"].(object)["name"] != "Existing label" {
		t.Fatal("unmanaged preset option changed")
	}
}

func TestAIOTVMediathekPreset(t *testing.T) {
	const manifest = "https://tv.example/addons/public-tv/mediathek/manifest.json"
	state := presetState{
		Kind: types.StringValue("aiotv_mediathek"), ManifestURL: types.StringValue(manifest),
	}
	preset, err := desired(state)
	if err != nil {
		t.Fatal(err)
	}
	liveTV := object{"instanceId": "public-tv", "enabled": true, "type": "custom"}
	config := object{"presets": []any{liveTV}}
	preset.update(config)
	if !preset.matches(config) {
		t.Fatal("configured preset does not match the desired Mediathek")
	}
	if _, index := find(config["presets"], "instanceId", "public-tv"); index != 0 {
		t.Fatal("the Live TV preset must survive")
	}
	state.ManifestURL = types.StringValue("https://user:password@tv.example/manifest.json")
	if _, err := desired(state); err == nil {
		t.Fatal("a manifest with embedded credentials must be rejected")
	}
}

func TestDeleteUsesConditionalProfileUpdateWithoutIndexerCredentials(t *testing.T) {
	t.Setenv("NEWZNAB_CONFIG_JSON", "")
	t.Setenv("AIOSTREAMS_AUTH", "")
	t.Setenv("AIOSTREAMS_PROFILE_JAN_JSON", `{"uuid":"example","password":"credential"}`)
	config := object{"presets": []any{object{"instanceId": "imported-newznab"}, object{"instanceId": "keep"}}}
	writes := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-AIOStreams-Config-Revision", `"revision"`)
		if r.Method == http.MethodPut {
			if r.Header.Get("If-Match") != `"revision"` {
				w.WriteHeader(http.StatusPreconditionFailed)
				return
			}
			var body struct{ Config object }
			if json.NewDecoder(r.Body).Decode(&body) != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			config = body.Config
			writes++
		}
		_ = json.NewEncoder(w).Encode(object{"data": object{"userData": config}})
	}))
	defer server.Close()
	prior := client
	client = server.Client()
	defer func() { client = prior }()
	ok, err := reconcile(context.Background(), presetState{
		BaseURL: types.StringValue(server.URL), Profile: types.StringValue("jan"), Kind: types.StringValue("newznab"),
	}, "delete")
	_, preserved := find(config["presets"], "instanceId", "keep")
	if err != nil || !ok || writes != 1 || preserved < 0 {
		t.Fatalf("delete did not preserve sibling: %v", err)
	}
}
