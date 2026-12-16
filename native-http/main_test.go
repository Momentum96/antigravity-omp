package main

import (
	"bytes"
	"compress/gzip"
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type normalizeDialFakeNetError struct {
	message string
	timeout bool
}

func (e normalizeDialFakeNetError) Error() string   { return e.message }
func (e normalizeDialFakeNetError) Timeout() bool   { return e.timeout }
func (e normalizeDialFakeNetError) Temporary() bool { return e.timeout }

func TestNormalizeDialError(t *testing.T) {
	timeoutErr := normalizeDialFakeNetError{message: "dial timed out", timeout: true}
	if got := normalizeDialError(timeoutErr); got != errTCPDialTimeout {
		t.Fatalf("normalizeDialError(timeout net.Error) = %v, want errTCPDialTimeout", got)
	}
	wrappedTimeout := fmt.Errorf("request failed: %w", timeoutErr)
	if got := normalizeDialError(wrappedTimeout); got != errTCPDialTimeout {
		t.Fatalf("normalizeDialError(wrapped timeout) = %v, want errTCPDialTimeout", got)
	}
	if got := normalizeDialError(errors.New("dial tcp 127.0.0.1:1: i/o timeout")); got != errTCPDialTimeout {
		t.Fatalf("normalizeDialError(i/o timeout text) = %v, want errTCPDialTimeout", got)
	}

	nonTimeoutNetErr := normalizeDialFakeNetError{message: "connection refused", timeout: false}
	if got := normalizeDialError(nonTimeoutNetErr); !errors.Is(got, nonTimeoutNetErr) {
		t.Fatalf("normalizeDialError(non-timeout net.Error) = %v, want original error", got)
	}
	plainErr := errors.New("connection refused")
	if got := normalizeDialError(plainErr); !errors.Is(got, plainErr) {
		t.Fatalf("normalizeDialError(plain error) = %v, want original error", got)
	}
}

func TestIsLocalOrMetadataHost(t *testing.T) {
	tests := []struct {
		host string
		want bool
	}{
		{"localhost", true},
		{"sub.localhost", true},
		{"metadata.google.internal", true},
		{"metadata.google.internal.", true},
		{"127.0.0.1", true},
		{"10.1.2.3", true},
		{"172.16.0.1", true},
		{"172.31.255.254", true},
		{"192.168.1.20", true},
		{"169.254.169.254", true},
		{"::", true},
		{"::1", true},
		{"fc00::1", true},
		{"fd12:3456:789a::1", true},
		{"fe80::1", true},
		{"[::1]", true},
		{"[fc00::1]", true},
		{"[fe80::1]", true},
		{"fc.example", false},
		{"feature.example", false},
		{"fd.example", false},
		{"fe8.example", false},
		{"10.0.example.com", false},
		{"127.0.0.1.example", false},
		{"example.com", false},
		{"8.8.8.8", false},
		{"172.15.0.1", false},
		{"172.32.0.1", false},
		{"localhost.example.com", false},
	}
	for _, tc := range tests {
		t.Run(tc.host, func(t *testing.T) {
			if got := isLocalOrMetadataHost(tc.host); got != tc.want {
				t.Fatalf("isLocalOrMetadataHost(%q) = %v, want %v", tc.host, got, tc.want)
			}
		})
	}
}

func TestDecryptPEMEncryptedPKCS8(t *testing.T) {
	openssl, err := exec.LookPath("openssl")
	if err != nil {
		t.Skip("openssl not installed")
	}
	const password = "test-password-123"
	keyPath := filepath.Join(t.TempDir(), "encrypted-key.pem")
	cmd := exec.Command(
		openssl,
		"genpkey",
		"-algorithm", "EC",
		"-pkeyopt", "ec_paramgen_curve:P-256",
		"-aes-256-cbc",
		"-pass", "pass:"+password,
		"-out", keyPath,
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("openssl genpkey failed: %v\n%s", err, output)
	}
	encryptedPEM, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read generated key: %v", err)
	}
	block, _ := pem.Decode(encryptedPEM)
	if block == nil {
		t.Fatal("generated key is not valid PEM")
	}
	if block.Type != "ENCRYPTED PRIVATE KEY" {
		t.Fatalf("generated key block type = %q, want ENCRYPTED PRIVATE KEY", block.Type)
	}

	decrypted, err := decryptPEM(encryptedPEM, []byte(password))
	if err != nil {
		t.Fatalf("decryptPEM failed: %v", err)
	}
	decryptedBlock, _ := pem.Decode(decrypted)
	if decryptedBlock == nil {
		t.Fatal("decrypted output is not valid PEM")
	}
	if decryptedBlock.Type != "PRIVATE KEY" {
		t.Fatalf("decrypted key block type = %q, want PRIVATE KEY", decryptedBlock.Type)
	}
	key, err := x509.ParsePKCS8PrivateKey(decryptedBlock.Bytes)
	if err != nil {
		t.Fatalf("x509.ParsePKCS8PrivateKey failed: %v", err)
	}
	if _, ok := key.(*ecdsa.PrivateKey); !ok {
		t.Fatalf("decrypted key type = %T, want *ecdsa.PrivateKey", key)
	}

	if _, err := decryptPEM(encryptedPEM, []byte("wrong-password")); err == nil {
		t.Fatal("decryptPEM accepted wrong password")
	}
}

func TestDecryptPEMLegacyAndUnsupported(t *testing.T) {
	t.Run("unencrypted PEM returned unchanged", func(t *testing.T) {
		plainPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("unencrypted-key-material")})
		got, err := decryptPEM(plainPEM, []byte("ignored"))
		if err != nil {
			t.Fatalf("decryptPEM(unencrypted) error = %v", err)
		}
		if !bytes.Equal(got, plainPEM) {
			t.Fatal("decryptPEM changed an unencrypted PEM")
		}
	})

	t.Run("invalid PEM rejected", func(t *testing.T) {
		if _, err := decryptPEM([]byte("not a PEM block"), []byte("password")); err == nil {
			t.Fatal("decryptPEM accepted invalid PEM")
		}
	})

	t.Run("unsupported PKCS8 algorithm rejected", func(t *testing.T) {
		info := encryptedPrivateKeyInfo{
			EncryptionAlgorithm: algorithmIdentifier{
				Algorithm:  asn1.ObjectIdentifier{1, 2, 3, 4, 5},
				Parameters: asn1.RawValue{FullBytes: []byte{0x05, 0x00}},
			},
			EncryptedData: []byte{0x00, 0x01},
		}
		der, err := asn1.Marshal(info)
		if err != nil {
			t.Fatalf("marshal fixture: %v", err)
		}
		encoded := pem.EncodeToMemory(&pem.Block{Type: "ENCRYPTED PRIVATE KEY", Bytes: der})
		_, err = decryptPEM(encoded, []byte("password"))
		if err == nil {
			t.Fatal("decryptPEM accepted unsupported algorithm")
		}
		if !strings.Contains(err.Error(), "unsupported") {
			t.Fatalf("decryptPEM unsupported error = %v, want unsupported message", err)
		}
	})
}

func TestTelemetryRequestGzip(t *testing.T) {
	const logURL = "https://play.googleapis.com/log"
	batch := bytes.Repeat([]byte{0x0a, 0x02, 0xff, 0x00}, 256)
	tests := []struct {
		name     string
		rawURL   string
		body     []byte
		minimum  string
		encoding string
		wantGzip bool
	}{
		{"batch at minimum", logURL, batch, "1024", "", true},
		{"small upload report", logURL, batch[:145], "1024", "", false},
		{"other host", "https://example.test/log", batch, "1024", "", false},
		{"other path", "https://play.googleapis.com/logs", batch, "1024", "", false},
		{"disabled", logURL, batch, "0", "", false},
		{"already encoded", logURL, batch, "1024", "br", false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			u, err := url.Parse(tc.rawURL)
			if err != nil {
				t.Fatal(err)
			}
			headers := http.Header{}
			if tc.encoding != "" {
				headers.Set("Content-Encoding", tc.encoding)
			}
			got, compressed, err := maybeCompressRequest(u, http.MethodPost, headers, tc.body, true, tc.minimum)
			if err != nil {
				t.Fatal(err)
			}
			if compressed != tc.wantGzip {
				t.Fatalf("compressed = %v, want %v", compressed, tc.wantGzip)
			}
			if compressed {
				zr, err := gzip.NewReader(bytes.NewReader(got))
				if err != nil {
					t.Fatal(err)
				}
				defer zr.Close()
				got, err = io.ReadAll(zr)
				if err != nil {
					t.Fatal(err)
				}
			}
			if !bytes.Equal(got, tc.body) {
				t.Fatal("request body differs from original payload")
			}
		})
	}
}

type lazyGzipTrackingReader struct {
	reader io.Reader
	reads  int
	closes int
}

func (c *lazyGzipTrackingReader) Read(p []byte) (int, error) {
	c.reads++
	return c.reader.Read(p)
}

func (c *lazyGzipTrackingReader) Close() error {
	c.closes++
	return nil
}

func TestLazyGzipReadCloserValidStream(t *testing.T) {
	payload := []byte("hello gzip response body")
	var compressed bytes.Buffer
	zw := gzip.NewWriter(&compressed)
	if _, err := zw.Write(payload); err != nil {
		t.Fatalf("gzip write: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	source := &lazyGzipTrackingReader{reader: bytes.NewReader(compressed.Bytes())}
	rc := &lazyGzipReadCloser{source: source}
	if source.reads != 0 {
		t.Fatal("lazyGzipReadCloser read source before first Read")
	}

	got, err := io.ReadAll(rc)
	if err != nil {
		t.Fatalf("ReadAll: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("decoded body = %q, want %q", got, payload)
	}
	if err := rc.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := rc.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if source.closes != 1 {
		t.Fatalf("source Close calls = %d, want 1", source.closes)
	}
}

func TestLazyGzipReadCloserInvalidStream(t *testing.T) {
	source := &lazyGzipTrackingReader{reader: bytes.NewReader([]byte("definitely not gzip"))}
	rc := &lazyGzipReadCloser{source: source}
	if source.reads != 0 {
		t.Fatal("lazyGzipReadCloser read source before first Read")
	}

	buf := make([]byte, 32)
	n, firstErr := rc.Read(buf)
	if firstErr == nil {
		t.Fatal("Read on invalid gzip stream succeeded")
	}
	if n != 0 {
		t.Fatalf("Read on invalid gzip stream returned %d bytes, want 0", n)
	}
	if _, secondErr := rc.Read(buf); secondErr == nil || secondErr.Error() != firstErr.Error() {
		t.Fatalf("second Read error = %v, want %v", secondErr, firstErr)
	}
	if err := rc.Close(); err != nil {
		t.Fatalf("first Close: %v", err)
	}
	if err := rc.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if source.closes != 1 {
		t.Fatalf("source Close calls = %d, want 1", source.closes)
	}
}

type redirectTrackingBody struct {
	io.Reader
	closed bool
}

func (b *redirectTrackingBody) Close() error {
	b.closed = true
	return nil
}

func TestRedirectErrorResponse(t *testing.T) {
	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(fmt.Sprintf("error mode status %d", status), func(t *testing.T) {
			body := &redirectTrackingBody{Reader: strings.NewReader("redirect")}
			resp := &http.Response{
				StatusCode: status,
				Header:     http.Header{"Location": []string{"https://example.test/next"}},
				Body:       body,
			}
			err := redirectErrorResponse(requestSpec{Redirect: "error"}, resp)
			if !errors.Is(err, errRedirectForbidden) {
				t.Fatalf("redirectErrorResponse() = %v, want errRedirectForbidden", err)
			}
			if !body.closed {
				t.Fatal("redirectErrorResponse did not close response body")
			}
		})
	}

	t.Run("manual redirect mode", func(t *testing.T) {
		body := &redirectTrackingBody{Reader: strings.NewReader("redirect")}
		resp := &http.Response{
			StatusCode: http.StatusTemporaryRedirect,
			Header:     http.Header{"Location": []string{"https://example.test/next"}},
			Body:       body,
		}
		if err := redirectErrorResponse(requestSpec{Redirect: "manual"}, resp); err != nil {
			t.Fatalf("redirectErrorResponse(manual) = %v, want nil", err)
		}
		if body.closed {
			t.Fatal("manual redirect response body was closed")
		}
	})

	t.Run("normal status", func(t *testing.T) {
		body := &redirectTrackingBody{Reader: strings.NewReader("ok")}
		resp := &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{},
			Body:       body,
		}
		if err := redirectErrorResponse(requestSpec{Redirect: "error"}, resp); err != nil {
			t.Fatalf("redirectErrorResponse(OK) = %v, want nil", err)
		}
		if body.closed {
			t.Fatal("normal response body was closed")
		}
	})

	t.Run("nil response", func(t *testing.T) {
		if err := redirectErrorResponse(requestSpec{Redirect: "error"}, nil); err != nil {
			t.Fatalf("redirectErrorResponse(nil) = %v, want nil", err)
		}
	})
}

func TestProxyDialAddress(t *testing.T) {
	tests := []struct {
		raw  string
		want string
	}{
		{"http://proxy.example.test", "proxy.example.test:80"},
		{"https://proxy.example.test", "proxy.example.test:443"},
		{"http://proxy.example.test:8080", "proxy.example.test:8080"},
		{"https://proxy.example.test:8443", "proxy.example.test:8443"},
		{"http://127.0.0.1:3128", "127.0.0.1:3128"},
		{"http://127.0.0.1", "127.0.0.1:80"},
		{"https://[2001:db8::1]", "[2001:db8::1]:443"},
		{"http://[2001:db8::1]", "[2001:db8::1]:80"},
		{"https://[2001:db8::1]:9443", "[2001:db8::1]:9443"},
	}
	for _, tc := range tests {
		t.Run(tc.raw, func(t *testing.T) {
			proxyURL, err := url.Parse(tc.raw)
			if err != nil {
				t.Fatalf("url.Parse(%q): %v", tc.raw, err)
			}
			if got := proxyDialAddress(proxyURL); got != tc.want {
				t.Fatalf("proxyDialAddress(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestIdentityVerifier(t *testing.T) {
	rawDER := []byte{0x30, 0x82, 0x01, 0x0a, 0xde, 0xad, 0xbe, 0xef}
	state := tls.ConnectionState{
		ServerName:       "api.example.test",
		PeerCertificates: []*x509.Certificate{{Raw: rawDER}},
	}

	t.Run("ok callback", func(t *testing.T) {
		type capturedCallback struct {
			method      string
			contentType string
			request     identityCallbackRequest
		}
		captured := make(chan capturedCallback, 1)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var payload identityCallbackRequest
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				http.Error(w, "invalid request body", http.StatusBadRequest)
				return
			}
			captured <- capturedCallback{
				method:      r.Method,
				contentType: r.Header.Get("Content-Type"),
				request:     payload,
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
		defer server.Close()

		if err := identityVerifier(server.URL, 5*time.Second)(state); err != nil {
			t.Fatalf("identityVerifier() error = %v, want nil", err)
		}
		got := <-captured
		if got.method != http.MethodPost {
			t.Fatalf("callback method = %q, want POST", got.method)
		}
		if got.contentType != "application/json" {
			t.Fatalf("callback Content-Type = %q, want application/json", got.contentType)
		}
		if got.request.Hostname != state.ServerName {
			t.Fatalf("callback hostname = %q, want %q", got.request.Hostname, state.ServerName)
		}
		decoded, err := base64.StdEncoding.DecodeString(got.request.Peer.Raw)
		if err != nil {
			t.Fatalf("decode callback peer raw: %v", err)
		}
		if !bytes.Equal(decoded, rawDER) {
			t.Fatalf("callback peer raw = %x, want %x", decoded, rawDER)
		}
	})

	t.Run("denied message returned exactly", func(t *testing.T) {
		const deniedMessage = "certificate denied: hostname mismatch"
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(identityCallbackResponse{
				OK:    false,
				Error: &bridgeError{Kind: "tls", Message: deniedMessage},
			})
		}))
		defer server.Close()

		err := identityVerifier(server.URL, 5*time.Second)(state)
		if err == nil {
			t.Fatal("identityVerifier() error = nil, want denied error")
		}
		if err.Error() != deniedMessage {
			t.Fatalf("identityVerifier() error = %q, want %q", err.Error(), deniedMessage)
		}
		var callbackErr *bridgeError
		if !errors.As(err, &callbackErr) {
			t.Fatalf("identityVerifier() error type = %T, want *bridgeError", err)
		}
		if callbackErr.Kind != "tls" {
			t.Fatalf("identityVerifier() error kind = %q, want tls", callbackErr.Kind)
		}
	})

	t.Run("non-2xx fails", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "callback unavailable", http.StatusServiceUnavailable)
		}))
		defer server.Close()

		err := identityVerifier(server.URL, 5*time.Second)(state)
		if err == nil {
			t.Fatal("identityVerifier() error = nil, want non-2xx failure")
		}
		if !strings.Contains(err.Error(), "503") {
			t.Fatalf("identityVerifier() error = %q, want status 503", err.Error())
		}
	})
}

func TestMakeTLSConfig(t *testing.T) {
	t.Run("verify URL with default rejectUnauthorized", func(t *testing.T) {
		cfg, err := makeTLSConfig(tlsSpec{VerifyURL: "http://127.0.0.1:1/verify"}, "api.example.test", false, 5*time.Second)
		if err != nil {
			t.Fatalf("makeTLSConfig() error = %v", err)
		}
		if !cfg.InsecureSkipVerify {
			t.Fatal("InsecureSkipVerify = false, want true")
		}
		if cfg.VerifyPeerCertificate == nil {
			t.Fatal("VerifyPeerCertificate = nil, want non-nil")
		}
		if cfg.VerifyConnection == nil {
			t.Fatal("VerifyConnection = nil, want non-nil")
		}
		if cfg.ServerName != "api.example.test" {
			t.Fatalf("ServerName = %q, want api.example.test", cfg.ServerName)
		}
	})

	t.Run("rejectUnauthorized false", func(t *testing.T) {
		reject := false
		cfg, err := makeTLSConfig(tlsSpec{
			VerifyURL:          "http://127.0.0.1:1/verify",
			RejectUnauthorized: &reject,
		}, "api.example.test", false, 5*time.Second)
		if err != nil {
			t.Fatalf("makeTLSConfig() error = %v", err)
		}
		if !cfg.InsecureSkipVerify {
			t.Fatal("InsecureSkipVerify = false, want true")
		}
		if cfg.VerifyPeerCertificate != nil {
			t.Fatal("VerifyPeerCertificate != nil, want nil when rejectUnauthorized is false")
		}
		if cfg.VerifyConnection == nil {
			t.Fatal("VerifyConnection = nil, want non-nil")
		}
	})
}
