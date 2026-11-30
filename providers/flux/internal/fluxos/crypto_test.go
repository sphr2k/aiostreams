package fluxos

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"testing"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
)

func TestFluxIdentityAndSignature(t *testing.T) {
	key := secp256k1.PrivKeyFromBytes([]byte{1})
	owner := identity(key, true)
	if owner.Address != "1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH" {
		t.Fatal("incorrect compressed Flux ID")
	}
	sig, err := base64.StdEncoding.DecodeString(owner.Sign([]byte("flux")))
	if err != nil {
		t.Fatal(err)
	}
	one := sha256.Sum256([]byte("\x18Bitcoin Signed Message:\n\x04flux"))
	two := sha256.Sum256(one[:])
	public, compressed, err := ecdsa.RecoverCompact(sig, two[:])
	if err != nil || !compressed || !public.IsEqual(key.PubKey()) {
		t.Fatal("compact Bitcoin message signature did not recover owner")
	}
}

func TestEnterpriseEnvelope(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	plain := []byte(`{"contacts":[],"compose":[]}`)
	blob, err := encrypt(&key.PublicKey, plain)
	if err != nil {
		t.Fatal(err)
	}
	wire, err := base64.StdEncoding.DecodeString(blob)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := rsa.DecryptOAEP(sha256.New(), rand.Reader, key, wire[:256], nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := base64.StdEncoding.DecodeString(string(encoded))
	if err != nil {
		t.Fatal(err)
	}
	recovered, err := decrypt(base64.StdEncoding.EncodeToString(wire[256:]), raw)
	if err != nil || !bytes.Equal(plain, recovered) {
		t.Fatal("could not decrypt the enterprise envelope")
	}
	wire[len(wire)-1] ^= 1
	if _, err := decrypt(base64.StdEncoding.EncodeToString(wire[256:]), raw); err == nil {
		t.Fatal("accepted tampered enterprise ciphertext")
	}
}
