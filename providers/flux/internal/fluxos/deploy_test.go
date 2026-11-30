package fluxos

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
)

func TestRegistrationBudgetAndImmutableEnvelope(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var data any
		switch r.URL.Path {
		case "/apps/getpublickey":
			data = base64.StdEncoding.EncodeToString(der)
		case "/apps/verifyappregistrationspecifications", "/apps/verifyappupdatespecifications":
			var spec Specification
			if err := json.NewDecoder(r.Body).Decode(&spec); err != nil || spec.Enterprise == "" || len(spec.Components) != 0 || len(spec.Contacts) != 0 {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			data = spec
		case "/apps/calculatefiatandfluxprice":
			data = map[string]float64{"usd": 1, "flux": 10}
		default:
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "success", "data": data})
	})
	first, second := httptest.NewTLSServer(handler), httptest.NewTLSServer(handler)
	defer first.Close()
	defer second.Close()
	nodes := []string{first.URL, second.URL}
	ctx := WithNodeTrust(context.Background(), NodeTrust{
		strings.TrimPrefix(first.URL, "https://"):  sha256.Sum256(first.Certificate().Raw),
		strings.TrimPrefix(second.URL, "https://"): sha256.Sum256(second.Certificate().Raw),
	})
	owner := identity(secp256k1.PrivKeyFromBytes([]byte{11}), true)
	spec := Specification{Version: 8, Name: "example", Owner: owner.Address, Components: []Component{{Name: "app", Env: []string{"TOKEN=secret-value"}}}}
	if _, err := Prepare(ctx, nodes, spec, owner, true, 0); err == nil {
		t.Fatal("paid in-place update accepted")
	}
	update, err := Prepare(ctx, nodes, spec, owner, true, 1)
	if err != nil || update.Type != "fluxappupdate" || update.QuoteUSD != 1 {
		t.Fatal("paid update within its explicit budget should produce an update message", err)
	}
	if _, err := Prepare(ctx, nodes, spec, owner, false, .99); err == nil {
		t.Fatal("registration over budget accepted")
	}
	prepared, err := Prepare(ctx, nodes, spec, owner, false, 1)
	if err != nil {
		t.Fatal(err)
	}
	wire, err := json.Marshal(prepared)
	if err != nil {
		t.Fatal(err)
	}
	var restored Submission
	if err := json.Unmarshal(wire, &restored); err != nil {
		t.Fatal(err)
	}
	if prepared.Type != "fluxappregister" || prepared.QuoteUSD != 1 || prepared.Hash() != restored.Hash() {
		t.Fatal("registration journal replay changed the signed payload")
	}
}

func TestPublishedAppDistinguishesAbsenceFromFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apps/appspecifications/missing" {
			_, _ = w.Write([]byte(`{"status":"error","data":{"message":"Application: missing not found"}}`))
		} else {
			w.WriteHeader(503)
		}
	}))
	defer server.Close()
	if _, err := PublishedApp(context.Background(), server.URL, "missing"); !errors.Is(err, ErrAppMissing) {
		t.Fatal(err)
	}
	if _, err := PublishedApp(context.Background(), server.URL, "unknown"); err == nil || errors.Is(err, ErrAppMissing) {
		t.Fatal("gateway failure treated as an absent app")
	}
}
