package fluxos

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestCredentialsRequireTrustedTLS(t *testing.T) {
	var received atomic.Int32
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("zelidauth") == "owner" {
			received.Add(1)
		}
		fmt.Fprint(w, `{"status":"success","data":"ok"}`)
	})
	clear, tlsNode := httptest.NewServer(handler), httptest.NewTLSServer(handler)
	defer clear.Close()
	defer tlsNode.Close()
	var value string
	if Request(context.Background(), clear.URL, "/info", "owner", "", nil, &value) == nil {
		t.Fatal("allowed clear-text credential")
	}
	host := strings.TrimPrefix(tlsNode.URL, "https://")
	if Request(WithNodeTrust(context.Background(), NodeTrust{host: {}}), tlsNode.URL, "/info", "owner", "", nil, &value) == nil {
		t.Fatal("accepted the wrong pin")
	}
	if received.Load() != 0 {
		t.Fatal("untrusted HTTP/TLS request reached the handler")
	}
	ctx := WithNodeTrust(context.Background(), NodeTrust{host: sha256.Sum256(tlsNode.Certificate().Raw)})
	if err := Request(ctx, tlsNode.URL, "/info", "owner", "", nil, &value); err != nil || value != "ok" || received.Load() != 1 {
		t.Fatal("pinned request failed", err)
	}
}
