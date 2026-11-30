package fluxos

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

const Gateway = "https://api.runonflux.io"

var ErrAppMissing = errors.New("Flux service is not registered")

var httpClient = &http.Client{
	Timeout:       45 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func JSON(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	err := e.Encode(v)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), err
}

func Request(ctx context.Context, host, path, session, key string, data any, out any) error {
	method := http.MethodGet
	var input io.Reader
	if data != nil {
		method = http.MethodPost
		raw, err := JSON(data)
		if err != nil {
			return fmt.Errorf("cannot encode Flux request")
		}
		input = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, host+path, input)
	if err != nil {
		return fmt.Errorf("invalid Flux request")
	}
	if data != nil {
		req.Header.Set("Content-Type", "text/plain")
	}
	if session != "" {
		req.Header.Set("zelidauth", session)
	}
	if key != "" {
		req.Header.Set("enterprise-key", key)
	}
	client, err := requestClient(req, 45*time.Second)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("%s request failed", path)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s HTTP %d", path, resp.StatusCode)
	}
	var envelope struct {
		Status string
		Data   json.RawMessage
	}
	if json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&envelope) != nil {
		return fmt.Errorf("%s returned an invalid response", path)
	}
	if envelope.Status != "success" {
		if name, ok := strings.CutPrefix(path, "/apps/appspecifications/"); ok && !strings.Contains(name, "/") {
			var reason struct{ Message string }
			if json.Unmarshal(envelope.Data, &reason) == nil && strings.EqualFold(reason.Message, "Application: "+name+" not found") {
				return ErrAppMissing
			}
		}
		return fmt.Errorf("%s was rejected by Flux", path)
	}
	if out != nil && json.Unmarshal(envelope.Data, out) != nil {
		return fmt.Errorf("%s returned an unexpected payload", path)
	}
	return nil
}

type Component struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Image          string   `json:"repotag"`
	Ports          []int64  `json:"ports"`
	Domains        []string `json:"domains"`
	Env            []string `json:"environmentParameters"`
	Commands       []string `json:"commands"`
	ContainerPorts []int64  `json:"containerPorts"`
	Volume         string   `json:"containerData"`
	CPU            float64  `json:"cpu"`
	RAM            int64    `json:"ram"`
	Disk           int64    `json:"hdd"`
	RepoAuth       string   `json:"repoauth"`
}

type Specification struct {
	Version     int         `json:"version"`
	Name        string      `json:"name"`
	Description string      `json:"description"`
	Owner       string      `json:"owner"`
	Components  []Component `json:"compose"`
	Instances   int64       `json:"instances"`
	Contacts    []string    `json:"contacts"`
	Regions     []string    `json:"geolocation"`
	Term        int64       `json:"expire"`
	Nodes       []string    `json:"nodes"`
	StaticIP    bool        `json:"staticip"`
	Enterprise  string      `json:"enterprise"`
}

type Published struct {
	Specification
	Hash   string `json:"hash"`
	Height int64  `json:"height"`
}

type location struct {
	IP      string
	Network string
}

func endpoint(value string) string {
	addr, err := netip.ParseAddrPort(value)
	if err != nil {
		ip, err := netip.ParseAddr(value)
		if err != nil {
			return ""
		}
		addr = netip.AddrPortFrom(ip, 16127)
	}
	ip := addr.Addr()
	if !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || addr.Port() == 0 {
		return ""
	}
	return "http://" + net.JoinHostPort(ip.String(), strconv.Itoa(int(addr.Port())))
}

func Locations(ctx context.Context, gateway, name string) ([]string, error) {
	var list []location
	if err := Request(ctx, gateway, "/apps/location/"+name, "", "", nil, &list); err != nil {
		return nil, err
	}
	out := make([]string, 0, len(list))
	for _, entry := range list {
		if node := endpoint(entry.IP); node != "" {
			if secure, err := SecureNode(node); err == nil {
				out = append(out, secure)
			}
		}
	}
	return out, nil
}

func Read(ctx context.Context, node, session string, app Published) (Published, error) {
	var key string
	if err := Request(ctx, node, "/apps/getpublickey", session, "", map[string]string{"owner": app.Owner, "name": app.Name}, &key); err != nil {
		return Published{}, err
	}
	public, err := publicKey(key)
	if err != nil {
		return Published{}, err
	}
	sealed, raw, err := sessionKey(public)
	if err != nil {
		return Published{}, err
	}
	var result Published
	if err := Request(ctx, node, "/apps/appspecifications/"+app.Name+"/true", session, base64.StdEncoding.EncodeToString(sealed), nil, &result); err != nil {
		return Published{}, err
	}
	if result.Hash != app.Hash {
		return Published{}, fmt.Errorf("ArcaneOS node has stale application specification")
	}
	plain, err := decrypt(result.Enterprise, raw)
	if err != nil {
		return Published{}, err
	}
	var payload Specification
	if json.Unmarshal(plain, &payload) != nil || len(payload.Components) == 0 {
		return Published{}, fmt.Errorf("invalid private specification")
	}
	app.Components = payload.Components
	app.Contacts = payload.Contacts
	app.Enterprise = ""
	return app, nil
}

// SoftRedeploy requests a container recreation without touching mounted data.
// Flux sends a stream of concatenated JSON status records.
func SoftRedeploy(ctx context.Context, node, session, name string) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, node+"/apps/redeploy/"+name+"/false/false", nil)
	if err != nil {
		return fmt.Errorf("cannot construct Flux redeploy request")
	}
	request.Header.Set("zelidauth", session)
	transport, err := requestClient(request, 120*time.Second)
	if err != nil {
		return err
	}
	response, err := transport.Do(request)
	if err != nil {
		return fmt.Errorf("Flux soft redeploy request failed")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("Flux soft redeploy HTTP %d", response.StatusCode)
	}
	if _, err := io.Copy(io.Discard, io.LimitReader(response.Body, 4<<20)); err != nil {
		return fmt.Errorf("Flux redeploy response was interrupted")
	}
	return nil
}
