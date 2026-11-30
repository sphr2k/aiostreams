package aiostreams

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestProfileRetryReplaysConditionalWrite(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempt := attempts.Add(1)
		body, err := io.ReadAll(r.Body)
		if err != nil || string(body) != `{"config":{}}` || r.Method != http.MethodPut || r.Header.Get("If-Match") != `"revision"` {
			t.Errorf("retry changed the conditional request")
		}
		if attempt == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		w.WriteHeader(http.StatusPreconditionFailed)
	}))
	defer server.Close()

	req, err := http.NewRequest(http.MethodPut, server.URL, strings.NewReader(`{"config":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("If-Match", `"revision"`)
	response, err := doProfileRequest(server.Client(), req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if attempts.Load() != 2 || response.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("got HTTP %d after %d attempts", response.StatusCode, attempts.Load())
	}
}

func TestProfileRetryDelay(t *testing.T) {
	now := time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)
	for value, want := range map[string]time.Duration{
		"8": 8 * time.Second,
		now.Add(9 * time.Second).Format(http.TimeFormat):  9 * time.Second,
		now.Add(-1 * time.Second).Format(http.TimeFormat): 0,
		"":    profileDefaultDelay,
		"999": profileMaxWait + time.Second,
	} {
		if got := profileRetryDelay(value, now); got != want {
			t.Errorf("%q: got %v, want %v", value, got, want)
		}
	}
}
