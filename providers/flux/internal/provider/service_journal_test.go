package provider

import (
	"testing"
	"time"

	"github.com/local/terraform-provider-flux/internal/fluxos"
)

func TestJournalNeverAutoReplacesUnresolvedOperation(t *testing.T) {
	now := time.Now()
	record := operationRecord{Previous: "prior", Submission: fluxos.Submission{Timestamp: now.Add(-2 * time.Hour).UnixMilli()}}
	hash := record.Submission.Hash()
	live := fluxos.Published{Hash: "prior", Height: 100}
	for _, sample := range []struct {
		name        string
		status      fluxos.MessageStatus
		acknowledge string
		ok, resume  bool
	}{
		{"still visible after expiry", fluxos.MessageStatus{Temporary: true}, "", true, true},
		{"confirming even with override", fluxos.MessageStatus{PermanentHeight: 110}, hash, false, false},
		{"absent but ambiguous", fluxos.MessageStatus{}, "", false, false},
		{"explicitly abandoned while absent", fluxos.MessageStatus{}, hash, true, false},
	} {
		t.Run(sample.name, func(t *testing.T) {
			resume, err := resumeOperation(record, sample.status, live, sample.acknowledge, now)
			if (err == nil) != sample.ok || resume != sample.resume {
				t.Fatalf("resume=%t error=%v", resume, err)
			}
		})
	}
}
