// Native HTTP/1.1 request server used by the TypeScript OMP extension.
//
// OMP loads a TypeScript entrypoint, so the extension keeps its OMP glue and
// delegates every upstream request to this Go process. Go owns request
// framing, compression, redirects, proxy CONNECT, certificate verification,
// client certificates, connection pooling, TLS and SSE body streaming.
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const metaHeader = "X-Agy-Meta"

type proxyEnvConfig struct {
	Provider        string `json:"provider"`
	ProviderGeneral string `json:"providerGeneral"`
	HTTPS           string `json:"https"`
	HTTPSLower      string `json:"httpsLower"`
	HTTP            string `json:"http"`
	HTTPLower       string `json:"httpLower"`
	ALL             string `json:"all"`
	ALLLower        string `json:"allLower"`
	NoProxy         string `json:"noProxy"`
	NoProxyLower    string `json:"noProxyLower"`
}

type tlsSpec struct {
	CA                 []string `json:"ca,omitempty"`
	Cert               string   `json:"cert,omitempty"`
	Key                string   `json:"key,omitempty"`
	Passphrase         string   `json:"passphrase,omitempty"`
	RejectUnauthorized *bool    `json:"rejectUnauthorized,omitempty"`
	ServerName         string   `json:"serverName,omitempty"`
	SkipHostname       bool     `json:"skipHostname,omitempty"`
}

type requestSpec struct {
	URL                   string         `json:"url"`
	Method                string         `json:"method"`
	Headers               [][2]string    `json:"headers"`
	BodyBase64            *string        `json:"bodyBase64,omitempty"`
	ProxyMode             string         `json:"proxyMode"`
	ProxyURL              string         `json:"proxyUrl,omitempty"`
	ProxyEnv              proxyEnvConfig `json:"proxyEnv"`
	TLS                   tlsSpec        `json:"tls"`
	Redirect              string         `json:"redirect,omitempty"`
	ProxyInsecure         bool           `json:"proxyInsecure,omitempty"`
	GzipMinimum           string         `json:"gzipMinimum,omitempty"`
	TCPDialTimeoutMs      string         `json:"tcpDialTimeoutMs,omitempty"`
	TLSHandshakeTimeoutMs string         `json:"tlsHandshakeTimeoutMs,omitempty"`
	HTTP2                 bool           `json:"http2,omitempty"`
}

type bridgeError struct {
	Kind    string `json:"kind,omitempty"`
	Message string `json:"message"`
	Code    string `json:"code,omitempty"`
}

func (e *bridgeError) Error() string        { return e.Message }
func (e *bridgeError) Is(target error) bool { return e == target }

var (
	errTCPDialTimeout    = &bridgeError{Kind: "error", Message: "Antigravity TCP dial timed out.", Code: "ETIMEDOUT"}
	errTLSHandshake      = &bridgeError{Kind: "error", Message: "Antigravity TLS handshake timed out.", Code: "ETIMEDOUT"}
	errRedirectForbidden = &bridgeError{Kind: "type", Message: "Antigravity redirect mode forbids redirects."}
	errRedirectLoop      = &bridgeError{Kind: "type", Message: "Antigravity stopped after 10 redirects."}
)

func typeError(message string) *bridgeError { return &bridgeError{Kind: "type", Message: message} }

type responseMeta struct {
	Status     int          `json:"status"`
	Headers    [][2]string  `json:"headers"`
	URL        string       `json:"url"`
	Redirected bool         `json:"redirected"`
	Error      *bridgeError `json:"error,omitempty"`
}

type preflightResult struct {
	OK    bool         `json:"ok"`
	Peer  *peerInfo    `json:"peer,omitempty"`
	Error *bridgeError `json:"error,omitempty"`
}

type peerInfo struct {
	Raw            string `json:"raw"`
	Subject        string `json:"subject"`
	Issuer         string `json:"issuer"`
	SubjectAltName string `json:"subjectAltName"`
	ValidFrom      string `json:"validFrom"`
	ValidTo        string `json:"validTo"`
	SerialNumber   string `json:"serialNumber"`
	Fingerprint    string `json:"fingerprint"`
	Fingerprint256 string `json:"fingerprint256"`
}

type bufferedConn struct {
	net.Conn
	reader io.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

type combinedReadCloser struct {
	io.Reader
	closers []io.Closer
}

func (c *combinedReadCloser) Close() error {
	var first error
	for _, closer := range c.closers {
		if err := closer.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

type connTrackerKey struct{}

type connectionTracker struct {
	ctx    context.Context
	cancel context.CancelFunc
	stop   func() bool
	mu     sync.Mutex
	conns  map[*trackedConn]struct{}
	closed bool
}

type trackedConn struct {
	net.Conn
	tracker *connectionTracker
}

func (c *trackedConn) Close() error {
	err := c.Conn.Close()
	c.tracker.remove(c)
	return err
}

func newConnectionTracker(parent context.Context) *connectionTracker {
	ctx, cancel := context.WithCancel(context.Background())
	tracker := &connectionTracker{ctx: ctx, cancel: cancel, conns: map[*trackedConn]struct{}{}}
	tracker.stop = context.AfterFunc(parent, tracker.abort)
	return tracker
}

func (t *connectionTracker) abort() {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	t.closed = true
	conns := make([]*trackedConn, 0, len(t.conns))
	for conn := range t.conns {
		conns = append(conns, conn)
	}
	t.conns = map[*trackedConn]struct{}{}
	t.mu.Unlock()
	t.cancel()
	for _, conn := range conns {
		_ = conn.Conn.Close()
	}
}

func (t *connectionTracker) markEstablished() {
	t.mu.Lock()
	t.closed = true
	t.conns = map[*trackedConn]struct{}{}
	t.mu.Unlock()
	if t.stop != nil {
		t.stop()
	}
	t.cancel()
}

func (t *connectionTracker) cleanup() {
	t.mu.Lock()
	if t.stop != nil {
		t.stop()
	}
	if t.closed {
		t.mu.Unlock()
		return
	}
	t.closed = true
	conns := make([]*trackedConn, 0, len(t.conns))
	for conn := range t.conns {
		conns = append(conns, conn)
	}
	t.conns = map[*trackedConn]struct{}{}
	t.mu.Unlock()
	t.cancel()
	for _, conn := range conns {
		_ = conn.Conn.Close()
	}
}

func (t *connectionTracker) wrap(conn net.Conn) net.Conn {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		_ = conn.Close()
		return conn
	}
	wrapped := &trackedConn{Conn: conn, tracker: t}
	t.conns[wrapped] = struct{}{}
	t.mu.Unlock()
	return wrapped
}

func (t *connectionTracker) remove(conn *trackedConn) {
	t.mu.Lock()
	delete(t.conns, conn)
	t.mu.Unlock()
}

type trackingTransport struct {
	base *http.Transport
}

func (t *trackingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	tracker := newConnectionTracker(req.Context())
	ctx := context.WithValue(req.Context(), connTrackerKey{}, tracker)
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { tracker.markEstablished() },
	})
	clone := req.Clone(ctx)
	resp, err := t.base.RoundTrip(clone)
	if err != nil {
		tracker.cleanup()
	}
	return resp, err
}

var (
	stateMu              sync.Mutex
	transportPool        = map[string]*http.Transport{}
	gzipUnsupportedHosts = map[string]bool{}
)

func main() {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println(listener.Addr().String())

	go func() {
		var buf [1]byte
		_, _ = os.Stdin.Read(buf[:])
		os.Exit(0)
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/execute", handleExecute)
	mux.HandleFunc("/preflight", handlePreflight)
	server := &http.Server{Handler: mux}
	_ = server.Serve(listener)
}

func writeErrorMeta(w http.ResponseWriter, err *bridgeError) {
	raw, _ := json.Marshal(responseMeta{Error: err})
	w.Header().Set(metaHeader, base64.StdEncoding.EncodeToString(raw))
	w.WriteHeader(http.StatusOK)
}

func handlePreflight(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 128<<20))
	if err != nil {
		encodePreflight(w, preflightResult{OK: false, Error: &bridgeError{Message: err.Error()}})
		return
	}
	var spec requestSpec
	if err := json.Unmarshal(body, &spec); err != nil {
		encodePreflight(w, preflightResult{OK: false, Error: &bridgeError{Kind: "type", Message: err.Error()}})
		return
	}
	u, err := url.Parse(spec.URL)
	if err != nil {
		encodePreflight(w, preflightResult{OK: false, Error: typeError(err.Error())})
		return
	}
	proxyURL, err := resolveProxy(spec, u)
	if err != nil {
		encodePreflight(w, preflightResult{OK: false, Error: classifyError(err, r.Context())})
		return
	}
	host := strings.Trim(u.Hostname(), "[]")
	serverName := spec.TLS.ServerName
	if serverName == "" {
		serverName = host
	}
	cfg, err := makeTLSConfig(spec.TLS, serverName, true, spec.HTTP2)
	if err != nil {
		encodePreflight(w, preflightResult{OK: false, Error: &bridgeError{Message: err.Error()}})
		return
	}
	conn, err := dialTarget(r.Context(), spec, u, proxyURL)
	if err != nil {
		encodePreflight(w, preflightResult{OK: false, Error: classifyError(err, r.Context())})
		return
	}
	tlsConn := tls.Client(conn, cfg)
	stop := context.AfterFunc(r.Context(), func() { _ = tlsConn.Close() })
	handshakeErr := tlsConn.HandshakeContext(r.Context())
	stop()
	if handshakeErr != nil {
		_ = tlsConn.Close()
		encodePreflight(w, preflightResult{OK: false, Error: classifyError(handshakeErr, r.Context())})
		return
	}
	var peer *peerInfo
	if state := tlsConn.ConnectionState(); len(state.PeerCertificates) > 0 {
		peer = describePeer(state.PeerCertificates[0])
	}
	_ = tlsConn.Close()
	encodePreflight(w, preflightResult{OK: true, Peer: peer})
}

func encodePreflight(w http.ResponseWriter, result preflightResult) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(result)
}

func handleExecute(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 200<<20))
	if err != nil {
		writeErrorMeta(w, &bridgeError{Message: err.Error()})
		return
	}
	var spec requestSpec
	if err := json.Unmarshal(body, &spec); err != nil {
		writeErrorMeta(w, &bridgeError{Kind: "type", Message: err.Error()})
		return
	}
	meta, stream, err := startRequest(r.Context(), spec)
	if err != nil {
		writeErrorMeta(w, classifyError(err, r.Context()))
		return
	}
	defer stream.Close()
	raw, _ := json.Marshal(meta)
	w.Header().Set(metaHeader, base64.StdEncoding.EncodeToString(raw))
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	if flusher != nil {
		flusher.Flush()
	}
	buf := make([]byte, 32*1024)
	for {
		n, readErr := stream.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				return
			}
			if r.Context().Err() != nil {
				return
			}
			panic(http.ErrAbortHandler)
		}
	}
}

func startRequest(ctx context.Context, spec requestSpec) (*responseMeta, io.ReadCloser, error) {
	u, err := url.Parse(spec.URL)
	if err != nil {
		return nil, nil, typeError(err.Error())
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return nil, nil, typeError("Antigravity transport requires HTTP or HTTPS.")
	}
	if spec.ProxyMode == "url" && spec.ProxyURL == "" {
		return nil, nil, typeError("Use false to explicitly disable the proxy.")
	}
	var bodyBytes []byte
	hasBody := spec.BodyBase64 != nil
	if hasBody {
		bodyBytes, err = base64.StdEncoding.DecodeString(*spec.BodyBase64)
		if err != nil {
			return nil, nil, typeError("invalid request body encoding")
		}
	}
	if (spec.Method != "POST" || !hasBody) && (spec.Method != "GET" || hasBody) {
		return nil, nil, typeError("Antigravity transport requires a string POST body or a bodyless GET.")
	}
	proxyURL, err := resolveProxy(spec, u)
	if err != nil {
		return nil, nil, err
	}
	if proxyURL != nil && u.Scheme == "http" {
		return nil, nil, typeError("Plain HTTP is supported only without a proxy.")
	}

	headers := normaliseHeaders(spec.Headers)
	originalBody := bodyBytes
	compressedBody, compressed, err := maybeCompressRequest(u, spec.Method, headers, bodyBytes, hasBody, spec.GzipMinimum)
	if err != nil {
		return nil, nil, err
	}
	if compressed {
		bodyBytes = compressedBody
		headers.Set("Content-Encoding", "gzip")
	}
	streamOperation := spec.Method == "POST" && ccpaOperationPath(u.Path) == "/v1internal:streamGenerateContent"
	streamChunked := streamOperation && hasBody && !compressed

	tr, err := transportFor(spec, proxyURL)
	if err != nil {
		return nil, nil, err
	}
	req, err := buildRequest(ctx, u, spec.Method, bodyBytes, hasBody, headers, streamChunked)
	if err != nil {
		return nil, nil, err
	}
	redirected := false
	client := &http.Client{Transport: &trackingTransport{base: tr}, CheckRedirect: redirectPolicy(spec, compressed, streamOperation, &redirected)}
	resp, err := client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	if compressed && resp.StatusCode == 415 && !redirected {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 32*1024))
		_ = resp.Body.Close()
		stateMu.Lock()
		gzipUnsupportedHosts[u.Host] = true
		stateMu.Unlock()
		compressed = false
		bodyBytes = originalBody
		headers.Del("Content-Encoding")
		streamChunked = streamOperation && hasBody
		req, err = buildRequest(ctx, u, spec.Method, bodyBytes, hasBody, headers, streamChunked)
		if err != nil {
			return nil, nil, err
		}
		redirected = false
		client = &http.Client{Transport: &trackingTransport{base: tr}, CheckRedirect: redirectPolicy(spec, false, streamOperation, &redirected)}
		resp, err = client.Do(req)
		if err != nil {
			return nil, nil, err
		}
	}

	body := resp.Body
	if strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip") {
		gz, gzErr := gzip.NewReader(resp.Body)
		if gzErr != nil {
			_ = resp.Body.Close()
			return nil, nil, gzErr
		}
		body = &combinedReadCloser{Reader: gz, closers: []io.Closer{gz, resp.Body}}
	}
	meta := &responseMeta{
		Status:     resp.StatusCode,
		Headers:    flattenHeaders(resp.Header),
		URL:        resp.Request.URL.String(),
		Redirected: redirected,
	}
	return meta, body, nil
}

func normaliseHeaders(pairs [][2]string) http.Header {
	headers := make(http.Header)
	for _, pair := range pairs {
		headers.Add(pair[0], pair[1])
	}
	for _, name := range []string{
		"Accept", "Anthropic-Beta", "Connection", "Keep-Alive", "Proxy-Connection",
		"Transfer-Encoding", "Upgrade", "Host", "Content-Length", "Proxy-Authorization",
	} {
		headers.Del(name)
	}
	if headers.Get("Accept-Encoding") == "" {
		headers.Set("Accept-Encoding", "gzip")
	}
	ua := headers.Get("User-Agent")
	if strings.HasPrefix(ua, "antigravity/hub/") {
		ua = strings.Replace(ua, "antigravity/hub/", "antigravity/cli/", 1)
		ua = strings.TrimSuffix(ua, ")") + "; auth_method=consumer)"
		headers.Set("User-Agent", ua)
	} else if ua == "" {
		headers.Set("User-Agent", "Go-http-client/1.1")
	}
	return headers
}

func maybeCompressRequest(u *url.URL, method string, headers http.Header, body []byte, hasBody bool, gzipMinimum string) ([]byte, bool, error) {
	if method != "POST" || !hasBody || ccpaOperationPath(u.Path) != "/v1internal:streamGenerateContent" {
		return body, false, nil
	}
	if headers.Get("Content-Encoding") != "" {
		return body, false, nil
	}
	minimum := parseGzipMinimum(gzipMinimum)
	if minimum <= 0 {
		return body, false, nil
	}
	stateMu.Lock()
	unsupported := gzipUnsupportedHosts[u.Host]
	stateMu.Unlock()
	if unsupported {
		return body, false, nil
	}
	size := len(body)
	if size < minimum || size > 128*1024*1024 {
		return body, false, nil
	}
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(body); err != nil {
		return nil, false, err
	}
	if err := writer.Close(); err != nil {
		return nil, false, err
	}
	encoded := buffer.Bytes()
	if len(encoded) <= size-max(1, size/16) {
		return encoded, true, nil
	}
	return body, false, nil
}

func parseGzipMinimum(raw string) int {
	if raw == "" {
		return 0
	}
	digits := raw
	if strings.HasPrefix(digits, "+") {
		digits = digits[1:]
	}
	if digits == "" {
		return 0
	}
	for _, r := range digits {
		if r < '0' || r > '9' {
			return 0
		}
	}
	value, err := strconv.Atoi(digits)
	if err != nil || value < 0 {
		return 0
	}
	return value
}

func buildRequest(
	ctx context.Context,
	u *url.URL,
	method string,
	body []byte,
	hasBody bool,
	headers http.Header,
	streamChunked bool,
) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, u.String(), nil)
	if err != nil {
		return nil, typeError(err.Error())
	}
	req.Header = headers.Clone()
	if hasBody {
		req.Body = io.NopCloser(bytes.NewReader(body))
		if streamChunked {
			req.ContentLength = -1
			req.TransferEncoding = []string{"chunked"}
			req.GetBody = nil
		} else {
			req.ContentLength = int64(len(body))
			req.GetBody = func() (io.ReadCloser, error) {
				return io.NopCloser(bytes.NewReader(body)), nil
			}
		}
	}
	return req, nil
}

func redirectPolicy(spec requestSpec, generatedGzip, streamOperation bool, redirected *bool) func(*http.Request, []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		switch spec.Redirect {
		case "manual":
			return http.ErrUseLastResponse
		case "error":
			return errRedirectForbidden
		}
		if streamOperation && len(via) > 0 && via[0].Method == "POST" && req.Method == "POST" {
			// Native io.NopCloser hides GetBody for generation requests;
			// 307/308 cannot replay the potentially charged request.
			return http.ErrUseLastResponse
		}
		if generatedGzip && len(via) > 0 && via[0].Method != "GET" && req.Method == "GET" {
			req.Header.Del("Content-Encoding")
		}
		if len(via) > 0 && via[0].URL.Scheme == "https" && req.URL.Scheme == "http" {
			req.Header.Del("Referer")
		}
		if len(via) >= 10 {
			return errRedirectLoop
		}
		*redirected = true
		return nil
	}
}

func ccpaOperationPath(path string) string {
	offset := strings.LastIndex(path, "/v1internal")
	if offset == -1 {
		return ""
	}
	operation := path[offset:]
	const prefix = "/v1internal"
	if len(operation) == len(prefix) || (len(operation) > len(prefix) &&
		(operation[len(prefix)] == ':' || operation[len(prefix)] == '/')) {
		return operation
	}
	return ""
}

func parseTimeoutMillis(raw string, fallback time.Duration) time.Duration {
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value <= 0 {
		return fallback
	}
	return time.Duration(value) * time.Millisecond
}

func transportFor(spec requestSpec, proxyURL *url.URL) (*http.Transport, error) {
	proxyText := ""
	if proxyURL != nil {
		proxyText = proxyURL.String()
	}
	keyData, _ := json.Marshal(struct {
		TLS                   tlsSpec
		Proxy                 string
		ProxyInsecure         bool
		TCPDialTimeoutMs      string
		TLSHandshakeTimeoutMs string
		HTTP2                 bool
	}{spec.TLS, proxyText, spec.ProxyInsecure, spec.TCPDialTimeoutMs, spec.TLSHandshakeTimeoutMs, spec.HTTP2})
	sum := sha256.Sum256(keyData)
	key := hex.EncodeToString(sum[:])

	stateMu.Lock()
	if transport := transportPool[key]; transport != nil {
		stateMu.Unlock()
		return transport, nil
	}
	stateMu.Unlock()

	cfg, err := makeTLSConfig(spec.TLS, spec.TLS.ServerName, false, spec.HTTP2)
	if err != nil {
		return nil, err
	}
	dialTimeout := parseTimeoutMillis(spec.TCPDialTimeoutMs, 30*time.Second)
	tlsTimeout := parseTimeoutMillis(spec.TLSHandshakeTimeoutMs, 10*time.Second)
	dialer := &net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	dialContext := func(ctx context.Context, network, addr string) (net.Conn, error) {
		var tracker *connectionTracker
		if candidate, ok := ctx.Value(connTrackerKey{}).(*connectionTracker); ok {
			tracker = candidate
		}
		dialCtx := ctx
		if tracker != nil {
			dialCtx = tracker.ctx
		}
		conn, dialErr := dialer.DialContext(dialCtx, network, addr)
		if dialErr != nil {
			var netErr net.Error
			if errors.As(dialErr, &netErr) && netErr.Timeout() {
				return nil, errTCPDialTimeout
			}
			// http.Client wraps dial errors in url.Error and may strip
			// sentinel type through net/http internals; preserve text too.
			if strings.Contains(dialErr.Error(), "i/o timeout") || strings.Contains(dialErr.Error(), "Client.Timeout") {
				return nil, errTCPDialTimeout
			}
			return nil, dialErr
		}
		if tracker != nil {
			return tracker.wrap(conn), nil
		}
		return conn, nil
	}
	transport := &http.Transport{
		DialContext:         dialContext,
		TLSClientConfig:     cfg,
		TLSHandshakeTimeout: tlsTimeout,
		MaxIdleConns:        100,
		MaxIdleConnsPerHost: 100,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
	}
	if spec.HTTP2 {
		transport.ForceAttemptHTTP2 = true
	} else {
		transport.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	if proxyURL != nil {
		transport.Proxy = http.ProxyURL(proxyURL)
	}
	stateMu.Lock()
	if existing := transportPool[key]; existing != nil {
		stateMu.Unlock()
		transport.CloseIdleConnections()
		return existing, nil
	}
	transportPool[key] = transport
	stateMu.Unlock()
	return transport, nil
}

func makeTLSConfig(spec tlsSpec, serverName string, forceSkipHostname bool, http2 bool) (*tls.Config, error) {
	nextProtos := []string{"http/1.1"}
	if http2 {
		nextProtos = []string{"h2", "http/1.1"}
	}
	cfg := &tls.Config{
		ServerName: serverName,
		NextProtos: nextProtos,
	}
	var roots *x509.CertPool
	if len(spec.CA) > 0 {
		roots = x509.NewCertPool()
		for _, ca := range spec.CA {
			if !roots.AppendCertsFromPEM([]byte(ca)) {
				return nil, errors.New("failed to parse CA certificates")
			}
		}
		cfg.RootCAs = roots
	}
	if spec.Cert != "" || spec.Key != "" {
		certPEM := []byte(spec.Cert)
		keyPEM := []byte(spec.Key)
		if spec.Passphrase != "" {
			decrypted, err := decryptPEM(keyPEM, []byte(spec.Passphrase))
			if err != nil {
				return nil, err
			}
			keyPEM = decrypted
		}
		cert, err := tls.X509KeyPair(certPEM, keyPEM)
		if err != nil {
			return nil, err
		}
		cfg.Certificates = []tls.Certificate{cert}
	}
	rejectUnauthorized := true
	if spec.RejectUnauthorized != nil {
		rejectUnauthorized = *spec.RejectUnauthorized
	}
	if !rejectUnauthorized {
		cfg.InsecureSkipVerify = true
	} else if spec.SkipHostname || forceSkipHostname {
		cfg.InsecureSkipVerify = true
		cfg.VerifyPeerCertificate = func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 {
				return errors.New("tls: server sent no certificates")
			}
			opts := x509.VerifyOptions{
				Roots:         roots,
				Intermediates: x509.NewCertPool(),
				KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
			}
			for _, raw := range rawCerts[1:] {
				intermediate, err := x509.ParseCertificate(raw)
				if err != nil {
					return err
				}
				opts.Intermediates.AddCert(intermediate)
			}
			leaf, err := x509.ParseCertificate(rawCerts[0])
			if err != nil {
				return err
			}
			_, err = leaf.Verify(opts)
			return err
		}
	}
	return cfg, nil
}

func decryptPEM(keyPEM, password []byte) ([]byte, error) {
	block, _ := pem.Decode(keyPEM)
	if block == nil {
		return nil, errors.New("failed to decode PEM key")
	}
	if _, encrypted := block.Headers["Proc-Type"]; !encrypted {
		return keyPEM, nil
	}
	der, err := x509.DecryptPEMBlock(block, password)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: block.Type, Bytes: der}), nil
}

func flattenHeaders(headers http.Header) [][2]string {
	keys := make([]string, 0, len(headers))
	for key := range headers {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var pairs [][2]string
	for _, key := range keys {
		for _, value := range headers[key] {
			pairs = append(pairs, [2]string{key, value})
		}
	}
	return pairs
}

func classifyError(err error, ctx context.Context) *bridgeError {
	if err == nil {
		return &bridgeError{Message: "unknown bridge error"}
	}
	var bridgeErr *bridgeError
	if errors.As(err, &bridgeErr) {
		return bridgeErr
	}
	message := err.Error()
	if strings.Contains(message, "TLS handshake timeout") {
		return errTLSHandshake
	}
	if strings.Contains(message, "i/o timeout") || strings.Contains(message, "Client.Timeout") {
		return errTCPDialTimeout
	}
	if ctx.Err() != nil {
		return &bridgeError{Kind: "abort", Message: "The operation was aborted."}
	}
	return &bridgeError{Message: message}
}

func resolveProxy(spec requestSpec, u *url.URL) (*url.URL, error) {
	switch spec.ProxyMode {
	case "direct":
		return nil, nil
	case "url":
		return parseProxyURL(spec.ProxyURL)
	default:
		if shouldBypassProxy(spec.ProxyEnv, u) {
			return nil, nil
		}
		proxyText := spec.ProxyEnv.Provider
		if proxyText == "" {
			proxyText = spec.ProxyEnv.ProviderGeneral
		}
		if proxyText == "" {
			if u.Scheme == "https" || u.Scheme == "wss" {
				proxyText = spec.ProxyEnv.HTTPS
				if proxyText == "" {
					proxyText = spec.ProxyEnv.HTTPSLower
				}
			} else {
				proxyText = spec.ProxyEnv.HTTP
				if proxyText == "" {
					proxyText = spec.ProxyEnv.HTTPLower
				}
			}
		}
		if proxyText == "" {
			proxyText = spec.ProxyEnv.ALL
			if proxyText == "" {
				proxyText = spec.ProxyEnv.ALLLower
			}
		}
		if proxyText == "" {
			return nil, nil
		}
		return parseProxyURL(proxyText)
	}
}

func parseProxyURL(raw string) (*url.URL, error) {
	if raw == "" {
		return nil, typeError("Use false to explicitly disable the proxy.")
	}
	proxyURL, err := url.Parse(raw)
	if err != nil {
		return nil, typeError("Antigravity transport supports HTTP and HTTPS CONNECT proxies.")
	}
	if proxyURL.Scheme != "http" && proxyURL.Scheme != "https" {
		return nil, typeError("Antigravity transport supports HTTP and HTTPS CONNECT proxies.")
	}
	return proxyURL, nil
}

func shouldBypassProxy(env proxyEnvConfig, u *url.URL) bool {
	if isLocalOrMetadataHost(u.Hostname()) {
		return true
	}
	noProxy := env.NoProxy
	if noProxy == "" {
		noProxy = env.NoProxyLower
	}
	if noProxy == "" {
		return false
	}
	rules := strings.FieldsFunc(noProxy, func(r rune) bool {
		return r == ',' || r == ' ' || r == '\t' || r == '\n' || r == '\r'
	})
	targetHost := strings.ToLower(u.Hostname())
	targetPort := u.Port()
	if targetPort == "" {
		if u.Scheme == "https" || u.Scheme == "wss" {
			targetPort = "443"
		} else {
			targetPort = "80"
		}
	}
	for _, rawRule := range rules {
		rule := strings.TrimSpace(rawRule)
		if rule == "" {
			continue
		}
		if rule == "*" {
			return true
		}
		ruleHost := strings.ToLower(rule)
		rulePort := ""
		if strings.Contains(ruleHost, "]:") {
			lastColon := strings.LastIndex(ruleHost, ":")
			rulePort = ruleHost[lastColon+1:]
			ruleHost = ruleHost[:lastColon]
		} else if !strings.Contains(ruleHost, "]") && strings.Contains(ruleHost, ":") {
			lastColon := strings.LastIndex(ruleHost, ":")
			rulePort = ruleHost[lastColon+1:]
			ruleHost = ruleHost[:lastColon]
		}
		ruleHost = strings.TrimPrefix(strings.TrimSuffix(ruleHost, "]"), "[")
		if rulePort != "" && rulePort != targetPort {
			continue
		}
		if strings.HasPrefix(ruleHost, ".") {
			clean := ruleHost[1:]
			if targetHost == clean || strings.HasSuffix(targetHost, ruleHost) {
				return true
			}
		} else if targetHost == ruleHost || strings.HasSuffix(targetHost, "."+ruleHost) {
			return true
		}
	}
	return false
}

func isLocalOrMetadataHost(host string) bool {
	lower := strings.ToLower(host)
	if lower == "localhost" || strings.HasSuffix(lower, ".localhost") || lower == "metadata.google.internal" {
		return true
	}
	ip := strings.TrimPrefix(strings.TrimSuffix(lower, "]"), "[")
	parts := strings.Split(ip, ".")
	if len(parts) == 4 {
		a, e1 := strconv.Atoi(parts[0])
		b, e2 := strconv.Atoi(parts[1])
		if e1 == nil && e2 == nil {
			if a == 127 || a == 10 || a == 0 {
				return true
			}
			if a == 169 && b == 254 {
				return true
			}
			if a == 192 && b == 168 {
				return true
			}
			if a == 172 && b >= 16 && b <= 31 {
				return true
			}
		}
	}
	if ip == "::1" || ip == "::" {
		return true
	}
	if strings.HasPrefix(ip, "fe8") || strings.HasPrefix(ip, "fe9") || strings.HasPrefix(ip, "fea") || strings.HasPrefix(ip, "feb") {
		return true
	}
	if strings.HasPrefix(ip, "fc") || strings.HasPrefix(ip, "fd") {
		return true
	}
	return false
}

func dialTarget(ctx context.Context, spec requestSpec, u *url.URL, proxyURL *url.URL) (net.Conn, error) {
	host := strings.Trim(u.Hostname(), "[]")
	port := u.Port()
	if port == "" {
		if u.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	targetAddr := net.JoinHostPort(host, port)
	dialTimeout := parseTimeoutMillis(spec.TCPDialTimeoutMs, 30*time.Second)
	dialer := &net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	if proxyURL == nil {
		return dialer.DialContext(ctx, "tcp", targetAddr)
	}
	proxyAddr := proxyURL.Host
	if !strings.Contains(proxyAddr, ":") {
		if strings.EqualFold(proxyURL.Scheme, "https") {
			proxyAddr = net.JoinHostPort(proxyAddr, "443")
		} else {
			proxyAddr = net.JoinHostPort(proxyAddr, "80")
		}
	}
	conn, err := dialer.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		var netErr net.Error
		if errors.As(err, &netErr) && netErr.Timeout() {
			return nil, errTCPDialTimeout
		}
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	reader := bufio.NewReader(conn)
	if strings.EqualFold(proxyURL.Scheme, "https") {
		proxyCfg := &tls.Config{ServerName: proxyURL.Hostname(), NextProtos: []string{"http/1.1"}}
		if spec.ProxyInsecure || os.Getenv("NODE_TLS_REJECT_UNAUTHORIZED") == "0" {
			proxyCfg.InsecureSkipVerify = true
		} else if len(spec.TLS.CA) > 0 {
			pool := x509.NewCertPool()
			for _, ca := range spec.TLS.CA {
				_ = pool.AppendCertsFromPEM([]byte(ca))
			}
			proxyCfg.RootCAs = pool
		}
		proxyTLS := tls.Client(conn, proxyCfg)
		if err := proxyTLS.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, err
		}
		conn = proxyTLS
		reader = bufio.NewReader(conn)
	}
	connect := "CONNECT " + targetAddr + " HTTP/1.1\r\nHost: " + targetAddr +
		"\r\nUser-Agent: Go-http-client/1.1\r\n"
	if proxyURL.User != nil {
		password, _ := proxyURL.User.Password()
		auth := base64.StdEncoding.EncodeToString([]byte(proxyURL.User.Username() + ":" + password))
		connect += "Proxy-Authorization: Basic " + auth + "\r\n"
	}
	connect += "\r\n"
	if _, err := io.WriteString(conn, connect); err != nil {
		_ = conn.Close()
		return nil, err
	}
	statusLine, err := reader.ReadString('\n')
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	status := strings.TrimSpace(statusLine)
	for {
		headerLine, readErr := reader.ReadString('\n')
		if readErr != nil {
			_ = conn.Close()
			return nil, readErr
		}
		if strings.TrimSpace(headerLine) == "" {
			break
		}
	}
	parts := strings.SplitN(status, " ", 3)
	if len(parts) < 2 || parts[1] != "200" {
		_ = conn.Close()
		return nil, fmt.Errorf("proxy CONNECT failed: %s", status)
	}
	stop()
	return &bufferedConn{Conn: conn, reader: reader}, nil
}

func describePeer(cert *x509.Certificate) *peerInfo {
	sum1 := sha1.Sum(cert.Raw)
	sum256 := sha256.Sum256(cert.Raw)
	var alt []string
	for _, name := range cert.DNSNames {
		alt = append(alt, "DNS:"+name)
	}
	for _, ip := range cert.IPAddresses {
		alt = append(alt, "IP Address:"+ip.String())
	}
	for _, email := range cert.EmailAddresses {
		alt = append(alt, "email:"+email)
	}
	return &peerInfo{
		Raw:            base64.StdEncoding.EncodeToString(cert.Raw),
		Subject:        cert.Subject.String(),
		Issuer:         cert.Issuer.String(),
		SubjectAltName: strings.Join(alt, ", "),
		ValidFrom:      cert.NotBefore.UTC().Format("Jan 2 15:04:05 2006 GMT"),
		ValidTo:        cert.NotAfter.UTC().Format("Jan 2 15:04:05 2006 GMT"),
		SerialNumber:   strings.ToUpper(cert.SerialNumber.Text(16)),
		Fingerprint:    colonHex(sum1[:]),
		Fingerprint256: colonHex(sum256[:]),
	}
}

func colonHex(data []byte) string {
	text := strings.ToUpper(hex.EncodeToString(data))
	parts := make([]string, 0, len(text)/2)
	for i := 0; i < len(text); i += 2 {
		parts = append(parts, text[i:i+2])
	}
	return strings.Join(parts, ":")
}
