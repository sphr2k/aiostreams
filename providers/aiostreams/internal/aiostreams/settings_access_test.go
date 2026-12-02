package aiostreams

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestDashboardAccessUsesServiceCredentialsOnlyAtAccess(t *testing.T) {
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cf-Access-Jwt-Assertion") != "test.jwt.value" ||
			r.Header.Get("CF-Access-Client-Secret") != "" || r.Header.Get("CF-Access-Client-Id") != "" {
			http.Error(w, "unexpected origin headers", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(object{"success": true, "data": object{}})
	}))
	defer origin.Close()

	access := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/dashboard/authorize" ||
			r.Header.Get("CF-Access-Client-Secret") != "test-secret" || r.Header.Get("CF-Access-Client-Id") != "test-id" {
			http.Error(w, "unexpected access request", http.StatusUnauthorized)
			return
		}
		http.SetCookie(w, &http.Cookie{Name: "CF_Authorization", Value: "test.jwt.value"})
		_ = json.NewEncoder(w).Encode(object{"origin": origin.URL})
	}))
	defer access.Close()

	base, _ := url.Parse(access.URL)
	session, err := accessDashboardLogin(context.Background(), base, "test-id", "test-secret", access.Client())
	if err != nil {
		t.Fatal(err)
	}
	var out object
	if err := session.request(context.Background(), http.MethodGet, dashboardSettingsPath, nil, &out); err != nil {
		t.Fatal(err)
	}
}
