package aiostreams

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/types"
)

func TestPlaybackSettingsAdoptAndUpdateOnlySubtitleMode(t *testing.T) {
	t.Setenv("AIOSTREAMS_PROFILE_JAN_JSON", `{"uuid":"profile-id","password":"fixture"}`)
	t.Setenv("AIOSTREAMS_READ_ONLY", "0")
	mode := "OnlyForced"
	writes, logouts := 0, 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/jellyfin/Users/AuthenticateByName" {
			_ = json.NewEncoder(w).Encode(object{"AccessToken": "token", "User": object{"Id": "profileid"}})
			return
		}
		if r.Header.Get("X-Emby-Token") != "token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/jellyfin/Users/profileid/Configuration":
			if r.Method == http.MethodGet {
				_ = json.NewEncoder(w).Encode(object{"SubtitleMode": mode, "AudioLanguages": []string{"ger"}})
				return
			}
			var patch map[string]string
			if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&patch) != nil ||
				len(patch) != 1 || patch["SubtitleMode"] != "Smart" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			writes++
			mode = patch["SubtitleMode"]
			w.WriteHeader(http.StatusNoContent)
		case "/jellyfin/Sessions/Logout":
			logouts++
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	prior := client
	client = server.Client()
	t.Cleanup(func() { client = prior })

	state := playbackSettingsState{
		BaseURL: types.StringValue(server.URL), Profile: types.StringValue("jan"), SubtitleMode: types.StringValue("OnlyForced"),
	}
	if got, err := state.reconcile(context.Background(), true); err != nil || got != "OnlyForced" || writes != 0 {
		t.Fatalf("adoption wrote to Jellyfin or failed: mode=%q writes=%d error=%v", got, writes, err)
	}
	state.SubtitleMode = types.StringValue("Smart")
	if got, err := state.reconcile(context.Background(), true); err != nil || got != "Smart" || writes != 1 {
		t.Fatalf("override did not update only subtitle mode: mode=%q writes=%d error=%v", got, writes, err)
	}
	t.Setenv("AIOSTREAMS_READ_ONLY", "1")
	state.SubtitleMode = types.StringValue("OnlyForced")
	if _, err := state.reconcile(context.Background(), true); err == nil || writes != 1 || logouts != 3 {
		t.Fatalf("read-only reconciliation did not preserve preferences or close the session: %v", err)
	}
}
