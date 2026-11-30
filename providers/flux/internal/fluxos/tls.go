package fluxos

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type tlsTrustKey struct{}
type NodeTrust map[string][32]byte

// Node addresses are the HTTPS endpoints, including the HTTPS API port.
func NewNodeTrust(values map[string]string) (NodeTrust, error) {
	trust := make(NodeTrust, len(values))
	for addr, pin := range values {
		endpoint, err := netip.ParseAddrPort(addr)
		if err != nil || !endpoint.Addr().IsGlobalUnicast() || endpoint.Addr().IsPrivate() || endpoint.Port() == 0 {
			return nil, fmt.Errorf("invalid pinned node address")
		}
		b, err := hex.DecodeString(strings.ReplaceAll(pin, ":", ""))
		if err != nil || len(b) != sha256.Size {
			return nil, fmt.Errorf("invalid SHA-256 node certificate fingerprint for %s", addr)
		}
		trust[endpoint.String()] = [32]byte(b)
	}
	return trust, nil
}

func WithNodeTrust(ctx context.Context, trust NodeTrust) context.Context {
	return context.WithValue(ctx, tlsTrustKey{}, trust)
}

func TrustedNodes(ctx context.Context, gateway string) []string {
	result := []string{gateway}
	trust, _ := ctx.Value(tlsTrustKey{}).(NodeTrust)
	for addr := range trust {
		result = append(result, "https://"+addr)
	}
	return result
}

func requestClient(req *http.Request, timeout time.Duration) (*http.Client, error) {
	if (req.Header.Get("zelidauth") != "" || req.Header.Get("enterprise-key") != "") && req.URL.Scheme != "https" {
		return nil, fmt.Errorf("refusing to send Flux credentials without HTTPS")
	}
	result := *httpClient
	result.Timeout = timeout
	trust, _ := req.Context().Value(tlsTrustKey{}).(NodeTrust)
	if pin, ok := trust[req.URL.Host]; ok && req.URL.Scheme == "https" {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.DisableKeepAlives = true
		transport.TLSClientConfig = &tls.Config{
			MinVersion: tls.VersionTLS12,
			// A pinned leaf replaces PKI for this endpoint only.
			InsecureSkipVerify: true,
			VerifyConnection: func(state tls.ConnectionState) error {
				if len(state.PeerCertificates) == 0 {
					return fmt.Errorf("Flux node did not return a certificate")
				}
				leaf := state.PeerCertificates[0]
				actual := sha256.Sum256(leaf.Raw)
				now := time.Now()
				if subtle.ConstantTimeCompare(actual[:], pin[:]) != 1 || now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
					return fmt.Errorf("Flux node certificate is untrusted or expired")
				}
				return nil
			},
		}
		result.Transport = transport
	}
	return &result, nil
}

func SecureNode(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "http" {
		return "", fmt.Errorf("invalid Flux node endpoint")
	}
	addr, err := netip.ParseAddrPort(u.Host)
	if err != nil || addr.Port() >= 65535 {
		return "", fmt.Errorf("invalid Flux node API port")
	}
	port, _ := strconv.Atoi(u.Port())
	return "https://" + netip.AddrPortFrom(addr.Addr(), uint16(port+1)).String(), nil
}
