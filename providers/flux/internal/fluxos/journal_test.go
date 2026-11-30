package fluxos

import (
	"context"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func TestR2JournalPreconditions(t *testing.T) {
	endpoint, bucket := os.Getenv("FLUX_TEST_R2_ENDPOINT"), os.Getenv("FLUX_TEST_R2_BUCKET")
	if endpoint == "" || bucket == "" {
		t.Skip("requires a scoped R2 integration target")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	j, err := NewJournal(endpoint, bucket, "test", strconv.FormatInt(time.Now().UnixNano(), 10))
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := j.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: aws.String(bucket), Key: aws.String(j.key)}); err != nil {
			t.Error(err)
		}
	}()
	if data, etag, err := j.Load(ctx); data != nil || etag != "" || err != nil {
		t.Fatal("new key was not empty", err)
	}
	if err := j.Save(ctx, []byte("one"), ""); err != nil {
		t.Fatal(err)
	}
	if err := j.Save(ctx, []byte("must-conflict"), ""); err == nil {
		t.Fatal("create raced successfully")
	}
	raw, old, err := j.Load(ctx)
	if err != nil || string(raw) != "one" || old == "" {
		t.Fatal("cannot read initial submission", err)
	}
	if err := j.Save(ctx, []byte("two"), old); err != nil {
		t.Fatal(err)
	}
	if err := j.Save(ctx, []byte("must-conflict"), old); err == nil {
		t.Fatal("stale ETag accepted")
	}
}
