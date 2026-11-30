package fluxos

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestReadinessDistinguishesDriftFromUnknown(t *testing.T) {
	const running = `{"status":"success","data":{"Created":"2026-11-29T18:00:00Z","State":{"Running":true},"Config":{"Image":"example:release","Cmd":["run"],"Env":["A=1"]},"HostConfig":{"NanoCpus":100000000,"Memory":209715200,"PortBindings":{"80/tcp":[{"HostPort":"31301"}]}},"Mounts":[{"Destination":"/data"}]}}`
	desired := Component{Name: "test", Image: "example:release", Commands: []string{"run"}, Env: []string{"A=1"}, CPU: 0.1, RAM: 200, Ports: []int64{31301}, ContainerPorts: []int64{80}, Volume: "/data"}
	tests := []struct {
		name     string
		status   int
		body     string
		alter    func(*Component)
		after    time.Time
		expected Readiness
	}{
		{"matches", 200, running, nil, time.Time{}, Running},
		{"old command", 200, running, func(c *Component) { c.Commands = []string{"new"} }, time.Time{}, Stale},
		{"old port", 200, running, func(c *Component) { c.Ports = []int64{31302} }, time.Time{}, Stale},
		{"old RAM", 200, running, func(c *Component) { c.RAM = 300 }, time.Time{}, Stale},
		{"old instance", 200, running, nil, time.Date(2026, 11, 29, 18, 1, 0, 0, time.UTC), Stale},
		{"inspect failure", 503, "", nil, time.Time{}, Unknown},
	}
	for _, sample := range tests {
		t.Run(sample.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(sample.status)
				_, _ = io.WriteString(w, sample.body)
			}))
			defer server.Close()
			want := desired
			if sample.alter != nil {
				sample.alter(&want)
			}
			if got := Ready(context.Background(), server.URL, "", "example", []Component{want}, RuntimeEvidence{CreatedAfter: sample.after}); got != sample.expected {
				t.Fatalf("unexpected readiness %v, want %v", got, sample.expected)
			}
		})
	}
}
