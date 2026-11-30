package fluxos

import (
	"bytes"
	"context"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
)

type Submission struct {
	Type      string          `json:"type"`
	Version   int             `json:"version"`
	Spec      json.RawMessage `json:"appSpecification"`
	Timestamp int64           `json:"timestamp"`
	QuoteUSD  float64         `json:"-"`
	Signature string          `json:"signature"`
}

func (s Submission) SigningPayload() []byte {
	return bytes.Join([][]byte{[]byte(s.Type), []byte(strconv.Itoa(s.Version)), s.Spec, []byte(strconv.FormatInt(s.Timestamp, 10))}, nil)
}

func (s Submission) Hash() string {
	digest := sha256.Sum256(append(s.SigningPayload(), s.Signature...))
	return hex.EncodeToString(digest[:])
}

func PublishedApp(ctx context.Context, gateway, name string) (Published, error) {
	var app Published

	reqErr := Request(ctx, gateway, "/apps/appspecifications/"+name, "", "", nil, &app)
	if errors.Is(reqErr, ErrAppMissing) {
		return app, ErrAppMissing
	}
	if reqErr == nil && app.Name == name && app.Hash != "" {
		return app, nil
	}
	// An API error or invalid response does not establish that a service is absent.
	return Published{}, fmt.Errorf("cannot confirm published specification for %s", name)
}

func Prepare(ctx context.Context, nodes []string, spec Specification, owner Identity, update bool, budget float64) (Submission, error) {
	probeKey, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		return Submission{}, err
	}
	probe, err := identity(probeKey, true).Session()
	if err != nil {
		return Submission{}, err
	}
	var agreedKey *rsa.PublicKey
	var agreed int
	for _, node := range nodes {
		var raw string
		if Request(ctx, node, "/apps/getpublickey", probe, "", map[string]string{"owner": owner.Address, "name": spec.Name}, &raw) != nil {
			continue
		}
		key, err := publicKey(raw)
		if err != nil {
			continue
		}
		if agreedKey != nil && !agreedKey.Equal(key) {
			return Submission{}, fmt.Errorf("ArcaneOS nodes disagree on the enterprise key")
		}
		agreedKey = key
		agreed++
	}
	if agreed < 2 {
		return Submission{}, fmt.Errorf("fewer than two nodes confirmed the enterprise key")
	}
	plain, err := JSON(struct {
		Contacts   []string    `json:"contacts"`
		Components []Component `json:"compose"`
	}{spec.Contacts, spec.Components})
	if err != nil {
		return Submission{}, err
	}
	spec.Enterprise, err = encrypt(agreedKey, plain)
	if err != nil {
		return Submission{}, err
	}

	spec.Components = []Component{}
	spec.Contacts = []string{}
	operation, path := "fluxappregister", "/apps/verifyappregistrationspecifications"
	if update {
		operation, path = "fluxappupdate", "/apps/verifyappupdatespecifications"
	}
	for _, node := range nodes {
		var verified json.RawMessage
		if Request(ctx, node, path, "", "", spec, &verified) != nil {
			continue
		}
		var roundtrip Specification
		if json.Unmarshal(verified, &roundtrip) != nil || !reflect.DeepEqual(spec, roundtrip) {
			continue
		}
		var canonical bytes.Buffer
		if json.Compact(&canonical, verified) != nil {
			continue
		}
		var quote struct{ USD, Flux *float64 }
		if Request(ctx, node, "/apps/calculatefiatandfluxprice", "", "", json.RawMessage(canonical.Bytes()), &quote) != nil {
			continue
		}
		if quote.USD == nil || quote.Flux == nil || *quote.USD < 0 || *quote.Flux < 0 || *quote.USD > budget ||
			(budget == 0 && *quote.Flux != 0) {
			if quote.USD == nil || quote.Flux == nil {
				return Submission{}, fmt.Errorf("Flux did not return a complete price quote")
			}
			return Submission{}, fmt.Errorf("Flux quoted USD %.2f (%.8g FLUX), outside the configured USD %.2f budget", *quote.USD, *quote.Flux, budget)
		}
		s := Submission{Type: operation, Version: 1, Spec: canonical.Bytes(), Timestamp: time.Now().UnixMilli()}
		s.QuoteUSD = *quote.USD
		s.Signature = owner.Sign(s.SigningPayload())
		return s, nil
	}
	return Submission{}, fmt.Errorf("ArcaneOS did not verify the enterprise specification")
}

type MessageStatus struct {
	Temporary       bool
	PermanentHeight int64
}

func LookupMessage(ctx context.Context, host, hash string) (MessageStatus, error) {
	var pending, permanent []struct {
		Hash   string
		Height int64
	}
	if err := Request(ctx, host, "/apps/temporarymessages/"+hash, "", "", nil, &pending); err != nil {
		return MessageStatus{}, err
	}
	if err := Request(ctx, host, "/apps/permanentmessages/"+hash, "", "", nil, &permanent); err != nil {
		return MessageStatus{}, err
	}
	var status MessageStatus
	for _, entry := range pending {
		if entry.Hash == hash {
			status.Temporary = true
		}
	}
	for _, entry := range permanent {
		if entry.Hash == hash {
			status.PermanentHeight = entry.Height
		}
	}
	return status, nil
}

func Visible(ctx context.Context, host, hash string) bool {
	var pending []struct{ Hash string }
	if Request(ctx, host, "/apps/temporarymessages/"+hash, "", "", nil, &pending) != nil {
		return false
	}
	for _, item := range pending {
		if item.Hash == hash {
			return true
		}
	}
	return false
}

func Submit(ctx context.Context, nodes []string, session string, s Submission) error {
	path := "/apps/appupdate"
	if s.Type == "fluxappregister" {
		path = "/apps/appregister"
	}
	hash := s.Hash()
	for _, node := range nodes {
		var result string
		if Request(ctx, node, path, session, "", s, &result) == nil && result == hash || Visible(ctx, node, hash) {
			return nil
		}
	}
	return errors.New("Flux did not acknowledge message " + hash)
}

type Readiness int

const (
	Unknown Readiness = iota
	Stale
	Running
)

type RuntimeEvidence struct {
	CreatedAfter time.Time
	Recreate     []string
	RemovedEnv   map[string][]string
}

func Ready(ctx context.Context, node, session, name string, components []Component, evidence RuntimeEvidence) Readiness {
	result := Running
	for _, component := range components {
		var inspected struct {
			Created time.Time
			Config  struct {
				Image    string
				Env, Cmd []string
			}
			State struct {
				Running bool
				Health  *struct{ Status string }
			}
			HostConfig struct {
				NanoCpus, CpuQuota, CpuPeriod, Memory int64
				PortBindings                          map[string][]struct{ HostPort string }
			}
			Mounts []struct{ Destination string }
		}
		err := Request(ctx, node, "/apps/appinspect/flux"+component.Name+"_"+name, session, "", nil, &inspected)
		if err != nil || inspected.Config.Image == "" {
			return Unknown
		}
		if !inspected.State.Running || inspected.Config.Image != component.Image ||
			(!evidence.CreatedAfter.IsZero() && (evidence.Recreate == nil || slices.Contains(evidence.Recreate, component.Name)) && inspected.Created.Before(evidence.CreatedAfter)) ||
			(len(component.Commands) > 0 && !slices.Equal(inspected.Config.Cmd, component.Commands)) {
			result = Stale
		}
		if inspected.State.Health != nil && inspected.State.Health.Status != "healthy" {
			return Unknown
		}
		runtime := inspected.HostConfig
		cpu := runtime.NanoCpus
		if cpu == 0 && runtime.CpuPeriod > 0 {
			cpu = int64(math.Round(float64(runtime.CpuQuota) / float64(runtime.CpuPeriod) * 1e9))
		}
		if cpu != int64(math.Round(component.CPU*1e9)) || runtime.Memory != component.RAM*(1<<20) {
			result = Stale
		}
		for binding, items := range runtime.PortBindings {
			if len(items) == 0 {
				continue
			}
			port, network, ok := strings.Cut(binding, "/")
			if !ok || (network != "tcp" && network != "udp") {
				result = Stale
				continue
			}
			for _, item := range items {
				expected := false
				for i, inner := range component.ContainerPorts {
					if i < len(component.Ports) && strconv.FormatInt(inner, 10) == port && strconv.FormatInt(component.Ports[i], 10) == item.HostPort {
						expected = true
						break
					}
				}
				if !expected {
					result = Stale
				}
			}
		}
		for _, line := range inspected.Config.Env {
			key, _, _ := strings.Cut(line, "=")
			if slices.Contains(evidence.RemovedEnv[component.Name], key) {
				result = Stale
			}
		}
		for i, port := range component.Ports {
			if i >= len(component.ContainerPorts) {
				return Unknown
			}
			wanted := strconv.FormatInt(port, 10)
			bindings := runtime.PortBindings[strconv.FormatInt(component.ContainerPorts[i], 10)+"/tcp"]
			if !slices.ContainsFunc(bindings, func(item struct{ HostPort string }) bool { return item.HostPort == wanted }) {
				result = Stale
			}
		}
		if component.Volume != "" && !slices.ContainsFunc(inspected.Mounts, func(item struct{ Destination string }) bool { return item.Destination == component.Volume }) {
			result = Stale
		}
		for _, line := range component.Env {
			if !slices.Contains(inspected.Config.Env, line) {
				result = Stale
			}
		}
	}
	return result
}
