package fluxos

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
)

type Journal struct {
	client *s3.Client
	bucket string
	key    string
}

func NewJournal(endpoint, bucket, owner, name string) (*Journal, error) {
	access, secret := os.Getenv("AWS_ACCESS_KEY_ID"), os.Getenv("AWS_SECRET_ACCESS_KEY")
	if endpoint == "" || bucket == "" || access == "" || secret == "" {
		return nil, fmt.Errorf("Flux changes require the shared operation journal and S3 credentials")
	}
	client := s3.NewFromConfig(aws.Config{Region: "auto", Credentials: credentials.NewStaticCredentialsProvider(access, secret, os.Getenv("AWS_SESSION_TOKEN"))}, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(endpoint)
		o.UsePathStyle = true
		o.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
		o.ResponseChecksumValidation = aws.ResponseChecksumValidationWhenRequired
	})
	return &Journal{client, bucket, "flux-operations/" + owner + "/" + name + ".json"}, nil
}

func (j *Journal) Load(ctx context.Context) ([]byte, string, error) {
	out, err := j.client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String(j.bucket), Key: aws.String(j.key)})
	if err != nil {
		var missing *types.NoSuchKey
		if errors.As(err, &missing) {
			return nil, "", nil
		}
		return nil, "", fmt.Errorf("could not read shared Flux operation journal: %w", err)
	}
	defer out.Body.Close()
	data, err := io.ReadAll(io.LimitReader(out.Body, 1<<20))
	return data, aws.ToString(out.ETag), err
}

func (j *Journal) Save(ctx context.Context, data []byte, etag string) error {
	in := &s3.PutObjectInput{Bucket: aws.String(j.bucket), Key: aws.String(j.key), Body: bytes.NewReader(data)}
	if etag == "" {
		in.IfNoneMatch = aws.String("*")
	} else {
		in.IfMatch = aws.String(etag)
	}
	_, err := j.client.PutObject(ctx, in)
	if err != nil {
		return fmt.Errorf("could not write shared Flux journal: %w", err)
	}
	return nil
}
