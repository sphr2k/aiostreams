package fluxos

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"strings"
	"time"

	"github.com/btcsuite/btcd/btcutil"
	"github.com/btcsuite/btcd/btcutil/base58"
	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
)

type Identity struct {
	key        *secp256k1.PrivateKey
	compressed bool
	Address    string
}

func LoadIdentity(wif string) (Identity, error) {
	key, err := btcutil.DecodeWIF(wif)
	if err != nil {
		return Identity{}, fmt.Errorf("invalid Flux owner WIF")
	}
	return identity(key.PrivKey, key.CompressPubKey), nil
}

func identity(key *secp256k1.PrivateKey, compressed bool) Identity {
	public := key.PubKey().SerializeUncompressed()
	if compressed {
		public = key.PubKey().SerializeCompressed()
	}
	return Identity{key, compressed, base58.CheckEncode(btcutil.Hash160(public), 0)}
}

func compactSize(dst *bytes.Buffer, size int) {
	switch {
	case size < 253:
		dst.WriteByte(byte(size))
	case size <= 65535:
		dst.WriteByte(253)
		_ = binary.Write(dst, binary.LittleEndian, uint16(size))
	default:
		dst.WriteByte(254)
		_ = binary.Write(dst, binary.LittleEndian, uint32(size))
	}
}

func (i Identity) Sign(message []byte) string {
	var raw bytes.Buffer
	prefix := []byte("Bitcoin Signed Message:\n")
	compactSize(&raw, len(prefix))
	raw.Write(prefix)
	compactSize(&raw, len(message))
	raw.Write(message)
	a := sha256.Sum256(raw.Bytes())
	digest := sha256.Sum256(a[:])
	return base64.StdEncoding.EncodeToString(ecdsa.SignCompact(i.key, digest[:], i.compressed))
}

func (i Identity) Session() (string, error) {
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		return "", err
	}
	phrase := fmt.Sprintf("%d%s", time.Now().UnixMilli(), hex.EncodeToString(random))
	session, _ := json.Marshal(map[string]string{"zelid": i.Address, "loginPhrase": phrase, "signature": i.Sign([]byte(phrase))})
	return string(session), nil
}

func publicKey(raw string) (*rsa.PublicKey, error) {
	var der []byte
	if block, _ := pem.Decode([]byte(raw)); block != nil {
		der = block.Bytes
	} else {
		var err error
		der, err = base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("invalid Flux encryption key")
		}
	}
	key, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, fmt.Errorf("invalid Flux encryption key")
	}
	rsaKey, ok := key.(*rsa.PublicKey)
	if !ok || rsaKey.Size() != 256 {
		return nil, fmt.Errorf("expected RSA-2048 Flux encryption key")
	}
	return rsaKey, nil
}

func sessionKey(key *rsa.PublicKey) (sealed, raw []byte, err error) {
	raw = make([]byte, 32)
	if _, err = rand.Read(raw); err != nil {
		return nil, nil, err
	}
	sealed, err = rsa.EncryptOAEP(sha256.New(), rand.Reader, key, []byte(base64.StdEncoding.EncodeToString(raw)), nil)
	return sealed, raw, err
}

func gcmFor(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func encrypt(key *rsa.PublicKey, data []byte) (string, error) {
	sealed, raw, err := sessionKey(key)
	if err != nil {
		return "", err
	}
	gcm, err := gcmFor(raw)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err = rand.Read(nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(gcm.Seal(append(sealed, nonce...), nonce, data, nil)), nil
}

func decrypt(blob string, raw []byte) ([]byte, error) {
	gcm, err := gcmFor(raw)
	if err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(blob)
	if err != nil || len(data) < gcm.NonceSize()+gcm.Overhead() {
		return nil, fmt.Errorf("invalid encrypted Flux response")
	}
	return gcm.Open(nil, data[:gcm.NonceSize()], data[gcm.NonceSize():], nil)
}
