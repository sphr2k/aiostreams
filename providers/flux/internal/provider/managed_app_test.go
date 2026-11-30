package provider

import (
	"context"
	"errors"
	"testing"
)

func TestAppOperationLock(t *testing.T) {
	t.Setenv("FLUX_OPERATION_DIR", t.TempDir())
	ctx := context.Background()
	first, err := lockAppOperation(ctx, "firstapp")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()

	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if competing, err := lockAppOperation(canceled, "firstapp"); !errors.Is(err, context.Canceled) {
		if competing != nil {
			competing.Close()
		}
		t.Fatalf("competing lock returned %v, want context.Canceled", err)
	}

	other, err := lockAppOperation(ctx, "otherapp")
	if err != nil {
		t.Fatal(err)
	}
	other.Close()

	if err := first.Close(); err != nil {
		t.Fatal(err)
	}
	retry, err := lockAppOperation(ctx, "firstapp")
	if err != nil {
		t.Fatal(err)
	}
	retry.Close()
}
