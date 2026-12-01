package aiostreams

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

type profileCredentials struct {
	UUID, Password string
}

func loadProfileCredentials(name string) (profileCredentials, error) {
	var credentials profileCredentials
	if !profileName.MatchString(name) {
		return credentials, fmt.Errorf("invalid profile name")
	}
	secret := "AIOSTREAMS_PROFILE_" + strings.ToUpper(name) + "_JSON"
	if json.Unmarshal([]byte(os.Getenv(secret)), &credentials) != nil || credentials.UUID == "" || credentials.Password == "" {
		return profileCredentials{}, fmt.Errorf("missing profile credentials from %s", secret)
	}
	return credentials, nil
}

const (
	profileRetryLimit   = 3
	profileDefaultDelay = 5 * time.Second
	profileMaxWait      = 30 * time.Second
)

func profileRetryDelay(header string, now time.Time) time.Duration {
	value := strings.TrimSpace(header)
	if seconds, err := strconv.ParseInt(value, 10, 64); err == nil && seconds >= 0 {
		if seconds > int64(profileMaxWait/time.Second) {
			return profileMaxWait + time.Second
		}
		return time.Duration(seconds) * time.Second
	}
	if retryAt, err := http.ParseTime(value); err == nil {
		return max(0, retryAt.Sub(now))
	}
	return profileDefaultDelay
}

func doProfileRequest(client *http.Client, req *http.Request) (*http.Response, error) {
	ctx := req.Context()
	var waited time.Duration
	for attempt := 0; ; attempt++ {
		next := req
		if attempt > 0 {
			next = req.Clone(ctx)
			if req.GetBody != nil {
				body, err := req.GetBody()
				if err != nil {
					return nil, fmt.Errorf("cannot replay profile request body")
				}
				next.Body = body
			}
		}
		response, err := client.Do(next)
		if err != nil {
			return nil, fmt.Errorf("profile API request failed")
		}
		if response.StatusCode != http.StatusTooManyRequests || attempt >= profileRetryLimit ||
			(req.Body != nil && req.Body != http.NoBody && req.GetBody == nil) {
			return response, nil
		}
		delay := profileRetryDelay(response.Header.Get("Retry-After"), time.Now())
		if delay > profileMaxWait-waited {
			return response, nil
		}
		response.Body.Close()
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
		waited += delay
	}
}
