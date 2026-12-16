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
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/tls"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"hash"
	"io"
	"net"
	"net/http"
	"net/netip"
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
	VerifyURL          string   `json:"verifyUrl,omitempty"`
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

func (e *bridgeError) Error() string { return e.Message }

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

type peerInfo struct {
	Raw string `json:"raw"`
}

type bufferedConn struct {
	net.Conn
	reader io.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

type lazyGzipReadCloser struct {
	source  io.ReadCloser
	reader  *gzip.Reader
	initErr error
	closed  bool
}

func (c *lazyGzipReadCloser) Read(p []byte) (int, error) {
	if c.closed {
		return 0, io.ErrClosedPipe
	}
	if c.reader == nil {
		if c.initErr != nil {
			return 0, c.initErr
		}
		reader, err := gzip.NewReader(c.source)
		if err != nil {
			c.initErr = err
			return 0, err
		}
		c.reader = reader
	}
	return c.reader.Read(p)
}

func (c *lazyGzipReadCloser) Close() error {
	if c.closed {
		return nil
	}
	c.closed = true
	var first error
	if c.reader != nil {
		if err := c.reader.Close(); err != nil && first == nil {
			first = err
		}
	}
	if err := c.source.Close(); err != nil && first == nil {
		first = err
	}
	return first
}

type connTrackerKey struct{}

type connectionTracker struct {
	ctx     context.Context
	cancel  context.CancelFunc
	stop    func() bool
	mu      sync.Mutex
	conns   map[*trackedConn]struct{}
	closed  bool
	aborted bool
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
	tracker.mu.Lock()
	tracker.stop = context.AfterFunc(parent, tracker.abort)
	tracker.mu.Unlock()
	return tracker
}

func (t *connectionTracker) abort() {
	t.finish(true)
}

func (t *connectionTracker) finish(closeConns bool) {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	t.closed = true
	if closeConns {
		t.aborted = true
	}
	stop := t.stop
	t.stop = nil
	var conns []*trackedConn
	if closeConns {
		conns = make([]*trackedConn, 0, len(t.conns))
		for conn := range t.conns {
			conns = append(conns, conn)
		}
	}
	t.conns = map[*trackedConn]struct{}{}
	t.mu.Unlock()
	if stop != nil {
		stop()
	}
	t.cancel()
	for _, conn := range conns {
		_ = conn.Conn.Close()
	}
}

func (t *connectionTracker) wrap(conn net.Conn) (net.Conn, error) {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		_ = conn.Close()
		return nil, context.Canceled
	}
	wrapped := &trackedConn{Conn: conn, tracker: t}
	t.conns[wrapped] = struct{}{}
	t.mu.Unlock()
	return wrapped, nil
}

func (t *connectionTracker) remove(conn *trackedConn) {
	t.mu.Lock()
	delete(t.conns, conn)
	t.mu.Unlock()
}

// detach hands ownership of an established connection to the caller and
// removes it from the tracker's pending set. It reports false if the tracker
// was aborted before the handoff, in which case the caller must close conn and
// fail the dial.
func (t *connectionTracker) detach(conn net.Conn) bool {
	tracked := trackedConnFrom(conn)
	if tracked == nil || tracked.tracker != t {
		return true
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.aborted {
		return false
	}
	delete(t.conns, tracked)
	return true
}

func trackedConnFrom(conn net.Conn) *trackedConn {
	switch c := conn.(type) {
	case *trackedConn:
		return c
	case *bufferedConn:
		return trackedConnFrom(c.Conn)
	case *tls.Conn:
		return trackedConnFrom(c.NetConn())
	default:
		return nil
	}
}

type trackingTransport struct {
	base http.RoundTripper
}

func (t *trackingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	tracker := newConnectionTracker(req.Context())
	ctx := context.WithValue(req.Context(), connTrackerKey{}, tracker)
	clone := req.Clone(ctx)
	resp, err := t.base.RoundTrip(clone)
	if err != nil {
		tracker.finish(true)
		return nil, err
	}
	tracker.finish(false)
	return resp, nil
}

type proxyRouteKey struct{}

type proxyRoute struct {
	url *url.URL
}

type routingTransport struct {
	base *http.Transport
	spec requestSpec
}

func (t *routingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	proxyURL, err := resolveProxy(t.spec, req.URL)
	if err != nil {
		return nil, err
	}
	if proxyURL != nil && req.URL.Scheme == "http" {
		return nil, typeError("Plain HTTP is supported only without a proxy.")
	}
	ctx := context.WithValue(req.Context(), proxyRouteKey{}, proxyRoute{url: proxyURL})
	clone := req.Clone(ctx)
	return t.base.RoundTrip(clone)
}

func newClientTransport(base *http.Transport, spec requestSpec) http.RoundTripper {
	return &trackingTransport{base: &routingTransport{base: base, spec: spec}}
}

const maxTransportPoolSize = 64

var (
	stateMu              sync.Mutex
	transportPool        = map[string]*http.Transport{}
	transportPoolOrder   []string
	gzipUnsupportedHosts = map[string]bool{}
)

func transportPoolGetLocked(key string) *http.Transport {
	transport := transportPool[key]
	if transport == nil {
		return nil
	}
	transportPoolTouchLocked(key)
	return transport
}

func transportPoolTouchLocked(key string) {
	for index, existing := range transportPoolOrder {
		if existing == key {
			copy(transportPoolOrder[index:], transportPoolOrder[index+1:])
			transportPoolOrder[len(transportPoolOrder)-1] = key
			return
		}
	}
	transportPoolOrder = append(transportPoolOrder, key)
}

func transportPoolStoreLocked(key string, transport *http.Transport) []*http.Transport {
	transportPool[key] = transport
	transportPoolTouchLocked(key)
	var evicted []*http.Transport
	for len(transportPool) > maxTransportPoolSize {
		oldest := ""
		found := false
		if len(transportPoolOrder) > 0 {
			oldest = transportPoolOrder[0]
			transportPoolOrder = transportPoolOrder[1:]
			found = true
		} else {
			for candidate := range transportPool {
				oldest = candidate
				found = true
				break
			}
		}
		if !found {
			break
		}
		stale, ok := transportPool[oldest]
		if !ok {
			continue
		}
		delete(transportPool, oldest)
		evicted = append(evicted, stale)
	}
	return evicted
}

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
	server := &http.Server{Handler: mux}
	_ = server.Serve(listener)
}

func writeErrorMeta(w http.ResponseWriter, err *bridgeError) {
	raw, _ := json.Marshal(responseMeta{Error: err})
	w.Header().Set(metaHeader, base64.StdEncoding.EncodeToString(raw))
	w.WriteHeader(http.StatusOK)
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

	tr, err := transportFor(spec)
	if err != nil {
		return nil, nil, err
	}
	roundTripper := newClientTransport(tr, spec)
	req, err := buildRequest(ctx, u, spec.Method, bodyBytes, hasBody, headers, streamChunked)
	if err != nil {
		return nil, nil, err
	}
	redirected := false
	newClient := func(generatedGzip bool) *http.Client {
		return &http.Client{
			Transport:     roundTripper,
			CheckRedirect: redirectPolicy(spec, generatedGzip, streamOperation, &redirected),
		}
	}
	client := newClient(compressed)
	resp, err := client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	if err := redirectErrorResponse(spec, resp); err != nil {
		return nil, nil, err
	}
	if compressed && resp.StatusCode == 415 && !redirected {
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
		client = newClient(false)
		resp, err = client.Do(req)
		if err != nil {
			return nil, nil, err
		}
		if err := redirectErrorResponse(spec, resp); err != nil {
			return nil, nil, err
		}
	}

	body := resp.Body
	if strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip") {
		body = &lazyGzipReadCloser{source: resp.Body}
		resp.Header.Del("Content-Encoding")
		resp.Header.Del("Content-Length")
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
	if method != "POST" || !hasBody || headers.Get("Content-Encoding") != "" {
		return body, false, nil
	}
	telemetryLog := u.Path == "/log" && strings.EqualFold(u.Hostname(), "play.googleapis.com")
	if !telemetryLog && ccpaOperationPath(u.Path) != "/v1internal:streamGenerateContent" {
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

func redirectErrorResponse(spec requestSpec, resp *http.Response) error {
	if spec.Redirect != "error" || resp == nil {
		return nil
	}
	switch resp.StatusCode {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		if resp.Body != nil {
			_ = resp.Body.Close()
		}
		return errRedirectForbidden
	}
	return nil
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

func transportFor(spec requestSpec) (*http.Transport, error) {
	keyData, _ := json.Marshal(struct {
		TLS                   tlsSpec
		ProxyMode             string
		ProxyURL              string
		ProxyEnv              proxyEnvConfig
		ProxyInsecure         bool
		TCPDialTimeoutMs      string
		TLSHandshakeTimeoutMs string
		HTTP2                 bool
	}{
		TLS:                   spec.TLS,
		ProxyMode:             spec.ProxyMode,
		ProxyURL:              spec.ProxyURL,
		ProxyEnv:              spec.ProxyEnv,
		ProxyInsecure:         spec.ProxyInsecure,
		TCPDialTimeoutMs:      spec.TCPDialTimeoutMs,
		TLSHandshakeTimeoutMs: spec.TLSHandshakeTimeoutMs,
		HTTP2:                 spec.HTTP2,
	})
	sum := sha256.Sum256(keyData)
	key := hex.EncodeToString(sum[:])

	stateMu.Lock()
	if transport := transportPoolGetLocked(key); transport != nil {
		stateMu.Unlock()
		return transport, nil
	}
	stateMu.Unlock()

	dialTimeout := parseTimeoutMillis(spec.TCPDialTimeoutMs, 30*time.Second)
	tlsTimeout := parseTimeoutMillis(spec.TLSHandshakeTimeoutMs, 10*time.Second)
	cfg, err := makeTLSConfig(spec.TLS, spec.TLS.ServerName, spec.HTTP2, tlsTimeout)
	if err != nil {
		return nil, err
	}
	proxyInsecure := spec.ProxyInsecure
	var proxyRoots *x509.CertPool
	if !proxyInsecure {
		proxyRoots, err = loadRootCAs(spec.TLS.CA)
		if err != nil {
			return nil, err
		}
	}
	tlsServerName := spec.TLS.ServerName
	verifyURL := spec.TLS.VerifyURL
	http2 := spec.HTTP2
	dialer := &net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	dialContext := func(ctx context.Context, network, addr string) (net.Conn, error) {
		tracker := trackerFromContext(ctx)
		dialCtx := ctx
		if tracker != nil {
			dialCtx = tracker.ctx
		}
		conn, dialErr := dialThroughRoute(dialCtx, network, addr, dialer, tracker, proxyURLFromContext(ctx), proxyInsecure, proxyRoots, tlsTimeout)
		if dialErr != nil {
			return nil, dialErr
		}
		if tracker != nil && !tracker.detach(conn) {
			_ = conn.Close()
			if dialCtx.Err() != nil {
				return nil, dialCtx.Err()
			}
			return nil, context.Canceled
		}
		return conn, nil
	}
	dialTLSContext := func(ctx context.Context, network, addr string) (net.Conn, error) {
		tracker := trackerFromContext(ctx)
		dialCtx := ctx
		if tracker != nil {
			dialCtx = tracker.ctx
		}
		conn, dialErr := dialThroughRoute(dialCtx, network, addr, dialer, tracker, proxyURLFromContext(ctx), proxyInsecure, proxyRoots, tlsTimeout)
		if dialErr != nil {
			return nil, dialErr
		}
		host := tlsServerName
		if host == "" {
			host, dialErr = hostnameFromAddr(addr)
			if dialErr != nil {
				_ = conn.Close()
				return nil, dialErr
			}
		}
		handshakeCtx, cancel := context.WithTimeout(dialCtx, tlsTimeout)
		tlsCfg := cfg.Clone()
		tlsCfg.ServerName = host
		if verifyURL != "" {
			tlsCfg.VerifyConnection = identityVerifierWithContext(handshakeCtx, verifyURL, tlsTimeout, host)
		}
		tlsConn := tls.Client(conn, tlsCfg)
		handshakeErr := tlsConn.HandshakeContext(handshakeCtx)
		handshakeContextErr := handshakeCtx.Err()
		cancel()
		if handshakeErr != nil {
			_ = conn.Close()
			if dialCtx.Err() != nil {
				return nil, dialCtx.Err()
			}
			var bridgeErr *bridgeError
			if errors.As(handshakeErr, &bridgeErr) {
				return nil, bridgeErr
			}
			if errors.Is(handshakeContextErr, context.DeadlineExceeded) || isTimeoutError(handshakeErr) {
				return nil, errTLSHandshake
			}
			return nil, handshakeErr
		}
		if tracker != nil && !tracker.detach(conn) {
			_ = conn.Close()
			if dialCtx.Err() != nil {
				return nil, dialCtx.Err()
			}
			return nil, context.Canceled
		}
		return tlsConn, nil
	}
	transport := &http.Transport{
		DialContext:         dialContext,
		DialTLSContext:      dialTLSContext,
		TLSClientConfig:     cfg,
		TLSHandshakeTimeout: tlsTimeout,
		MaxIdleConns:        100,
		MaxIdleConnsPerHost: 100,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
	}
	if http2 {
		transport.ForceAttemptHTTP2 = true
	} else {
		transport.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	stateMu.Lock()
	if existing := transportPoolGetLocked(key); existing != nil {
		stateMu.Unlock()
		transport.CloseIdleConnections()
		return existing, nil
	}
	evicted := transportPoolStoreLocked(key, transport)
	stateMu.Unlock()
	for _, stale := range evicted {
		stale.CloseIdleConnections()
	}
	return transport, nil
}

const proxyConnectTimeout = time.Minute

func trackerFromContext(ctx context.Context) *connectionTracker {
	tracker, _ := ctx.Value(connTrackerKey{}).(*connectionTracker)
	return tracker
}

func proxyURLFromContext(ctx context.Context) *url.URL {
	route, _ := ctx.Value(proxyRouteKey{}).(proxyRoute)
	return route.url
}

func hostnameFromAddr(addr string) (string, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return "", err
	}
	return host, nil
}

func proxyTunnelError(dialCtx context.Context, err error) error {
	if dialCtx.Err() != nil {
		return dialCtx.Err()
	}
	if isTimeoutError(err) {
		return errTCPDialTimeout
	}
	return err
}

func dialThroughRoute(
	dialCtx context.Context,
	network, addr string,
	dialer *net.Dialer,
	tracker *connectionTracker,
	proxyURL *url.URL,
	proxyInsecure bool,
	proxyRoots *x509.CertPool,
	tlsTimeout time.Duration,
) (net.Conn, error) {
	if proxyURL == nil {
		conn, dialErr := dialer.DialContext(dialCtx, network, addr)
		if dialErr != nil {
			return nil, normalizeDialError(dialErr)
		}
		if tracker != nil {
			wrapped, wrapErr := tracker.wrap(conn)
			if wrapErr != nil {
				if dialCtx.Err() != nil {
					return nil, dialCtx.Err()
				}
				return nil, wrapErr
			}
			return wrapped, nil
		}
		return conn, nil
	}
	if proxyURL.Hostname() == "" {
		return nil, typeError("Antigravity transport supports HTTP and HTTPS CONNECT proxies.")
	}
	proxyAddr := proxyDialAddress(proxyURL)
	rawConn, dialErr := dialer.DialContext(dialCtx, network, proxyAddr)
	if dialErr != nil {
		return nil, normalizeDialError(dialErr)
	}
	rawTunnel := net.Conn(rawConn)
	if tracker != nil {
		wrapped, wrapErr := tracker.wrap(rawTunnel)
		if wrapErr != nil {
			if dialCtx.Err() != nil {
				return nil, dialCtx.Err()
			}
			return nil, wrapErr
		}
		rawTunnel = wrapped
	}
	conn := rawTunnel
	stop := context.AfterFunc(dialCtx, func() { _ = rawTunnel.Close() })
	defer stop()
	closeTunnel := func() { _ = rawTunnel.Close() }

	if strings.EqualFold(proxyURL.Scheme, "https") {
		proxyCfg := &tls.Config{
			ServerName:         proxyURL.Hostname(),
			NextProtos:         []string{"http/1.1"},
			InsecureSkipVerify: proxyInsecure,
		}
		if !proxyInsecure {
			proxyCfg.RootCAs = proxyRoots
		}
		proxyTLS := tls.Client(conn, proxyCfg)
		handshakeCtx, cancel := context.WithTimeout(dialCtx, tlsTimeout)
		handshakeErr := proxyTLS.HandshakeContext(handshakeCtx)
		handshakeContextErr := handshakeCtx.Err()
		cancel()
		if handshakeErr != nil {
			closeTunnel()
			if dialCtx.Err() != nil {
				return nil, dialCtx.Err()
			}
			if errors.Is(handshakeContextErr, context.DeadlineExceeded) || isTimeoutError(handshakeErr) {
				return nil, errTLSHandshake
			}
			return nil, handshakeErr
		}
		conn = proxyTLS
	}
	if err := conn.SetDeadline(time.Now().Add(proxyConnectTimeout)); err != nil {
		closeTunnel()
		if dialCtx.Err() != nil {
			return nil, dialCtx.Err()
		}
		return nil, normalizeDialError(err)
	}
	connect := "CONNECT " + addr + " HTTP/1.1\r\nHost: " + addr +
		"\r\nUser-Agent: Go-http-client/1.1\r\n"
	if proxyURL.User != nil {
		password, _ := proxyURL.User.Password()
		auth := base64.StdEncoding.EncodeToString([]byte(proxyURL.User.Username() + ":" + password))
		connect += "Proxy-Authorization: Basic " + auth + "\r\n"
	}
	connect += "\r\n"
	if _, writeErr := io.WriteString(conn, connect); writeErr != nil {
		closeTunnel()
		return nil, proxyTunnelError(dialCtx, writeErr)
	}
	reader := bufio.NewReader(conn)
	statusLine, readErr := reader.ReadString('\n')
	if readErr != nil {
		closeTunnel()
		return nil, proxyTunnelError(dialCtx, readErr)
	}
	status := strings.TrimSpace(statusLine)
	for {
		headerLine, headerErr := reader.ReadString('\n')
		if headerErr != nil {
			closeTunnel()
			return nil, proxyTunnelError(dialCtx, headerErr)
		}
		if strings.TrimSpace(headerLine) == "" {
			break
		}
	}
	parts := strings.SplitN(status, " ", 3)
	if len(parts) < 2 || parts[1] != "200" {
		closeTunnel()
		return nil, fmt.Errorf("proxy CONNECT failed: %s", status)
	}
	if clearErr := conn.SetDeadline(time.Time{}); clearErr != nil {
		closeTunnel()
		if dialCtx.Err() != nil {
			return nil, dialCtx.Err()
		}
		return nil, clearErr
	}
	return &bufferedConn{Conn: conn, reader: reader}, nil
}

func proxyDialAddress(proxyURL *url.URL) string {
	port := proxyURL.Port()
	if port == "" {
		if strings.EqualFold(proxyURL.Scheme, "https") {
			port = "443"
		} else {
			port = "80"
		}
	}
	return net.JoinHostPort(proxyURL.Hostname(), port)
}

func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	// http.Client wraps dial errors in url.Error and may strip
	// sentinel type through net/http internals; preserve text too.
	message := err.Error()
	return strings.Contains(message, "i/o timeout") || strings.Contains(message, "Client.Timeout")
}

func normalizeDialError(err error) error {
	if isTimeoutError(err) {
		return errTCPDialTimeout
	}
	return err
}

type identityCallbackRequest struct {
	Hostname string   `json:"hostname"`
	Peer     peerInfo `json:"peer"`
}

type identityCallbackResponse struct {
	OK    bool         `json:"ok"`
	Error *bridgeError `json:"error,omitempty"`
}

func loadRootCAs(cas []string) (*x509.CertPool, error) {
	if len(cas) == 0 {
		return nil, nil
	}
	roots := x509.NewCertPool()
	for _, ca := range cas {
		if !roots.AppendCertsFromPEM([]byte(ca)) {
			return nil, errors.New("failed to parse CA certificates")
		}
	}
	return roots, nil
}

func identityVerifier(verifyURL string, timeout time.Duration, hostname ...string) func(tls.ConnectionState) error {
	return identityVerifierWithContext(context.Background(), verifyURL, timeout, hostname...)
}

func identityVerifierWithContext(parent context.Context, verifyURL string, timeout time.Duration, hostname ...string) func(tls.ConnectionState) error {
	if parent == nil {
		parent = context.Background()
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	explicitHostname := ""
	if len(hostname) > 0 {
		explicitHostname = hostname[0]
	}
	return func(state tls.ConnectionState) error {
		if len(state.PeerCertificates) == 0 {
			return errors.New("tls: server sent no certificates")
		}
		effectiveHostname := state.ServerName
		if explicitHostname != "" {
			effectiveHostname = explicitHostname
		}
		payload, err := json.Marshal(identityCallbackRequest{
			Hostname: effectiveHostname,
			Peer: peerInfo{
				Raw: base64.StdEncoding.EncodeToString(state.PeerCertificates[0].Raw),
			},
		})
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(parent, timeout)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, verifyURL, bytes.NewReader(payload))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if err != nil {
			return err
		}
		var answer identityCallbackResponse
		parseErr := json.Unmarshal(body, &answer)
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			if parseErr == nil && answer.Error != nil {
				callbackErr := *answer.Error
				if callbackErr.Kind == "" {
					callbackErr.Kind = "error"
				}
				return &callbackErr
			}
			return fmt.Errorf("TLS identity callback failed with status %d", resp.StatusCode)
		}
		if parseErr != nil {
			return fmt.Errorf("invalid TLS identity callback response: %w", parseErr)
		}
		if answer.OK {
			return nil
		}
		if answer.Error != nil {
			callbackErr := *answer.Error
			if callbackErr.Kind == "" {
				callbackErr.Kind = "error"
			}
			return &callbackErr
		}
		return errors.New("TLS identity callback denied connection")
	}
}

func makeTLSConfig(spec tlsSpec, serverName string, http2 bool, handshakeTimeout time.Duration) (*tls.Config, error) {
	nextProtos := nativeHTTP1ALPN
	if http2 {
		nextProtos = nativeHTTP2ALPN
	}
	cfg := &tls.Config{
		ServerName: serverName,
		NextProtos: nextProtos,
	}
	roots, err := loadRootCAs(spec.CA)
	if err != nil {
		return nil, err
	}
	if roots != nil {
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
	} else if spec.VerifyURL != "" {
		// Identity callbacks replace Go's hostname check, but chain
		// verification must still run before the callback.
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
	if spec.VerifyURL != "" {
		if serverName != "" {
			cfg.VerifyConnection = identityVerifier(spec.VerifyURL, handshakeTimeout, serverName)
		} else {
			cfg.VerifyConnection = identityVerifier(spec.VerifyURL, handshakeTimeout)
		}
	}
	return cfg, nil
}

var (
	oidPBES2          = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 5, 13}
	oidPBKDF2         = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 5, 12}
	oidHMACWithSHA1   = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 7}
	oidHMACWithSHA256 = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 9}
	oidHMACWithSHA384 = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 10}
	oidHMACWithSHA512 = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 11}
	oidAES128CBC      = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 2}
	oidAES192CBC      = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 22}
	oidAES256CBC      = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 42}
)

type algorithmIdentifier struct {
	Algorithm  asn1.ObjectIdentifier
	Parameters asn1.RawValue `asn1:"optional"`
}

type encryptedPrivateKeyInfo struct {
	EncryptionAlgorithm algorithmIdentifier
	EncryptedData       []byte
}

type pbes2Params struct {
	KeyDerivationFunc algorithmIdentifier
	EncryptionScheme  algorithmIdentifier
}

func decryptPEM(keyPEM, password []byte) ([]byte, error) {
	block, _ := pem.Decode(keyPEM)
	if block == nil {
		return nil, errors.New("failed to decode PEM key")
	}
	if block.Type == "ENCRYPTED PRIVATE KEY" {
		der, err := decryptPKCS8PrivateKey(block.Bytes, password)
		if err != nil {
			return nil, err
		}
		return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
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

func decryptPKCS8PrivateKey(der, password []byte) ([]byte, error) {
	var info encryptedPrivateKeyInfo
	rest, err := asn1.Unmarshal(der, &info)
	if err != nil || len(rest) != 0 {
		return nil, errors.New("failed to decode encrypted PKCS#8 key")
	}
	if !info.EncryptionAlgorithm.Algorithm.Equal(oidPBES2) {
		return nil, fmt.Errorf("unsupported encrypted PKCS#8 algorithm: %v", info.EncryptionAlgorithm.Algorithm)
	}
	var params pbes2Params
	rest, err = asn1.Unmarshal(info.EncryptionAlgorithm.Parameters.FullBytes, &params)
	if err != nil || len(rest) != 0 {
		return nil, errors.New("invalid PBES2 parameters")
	}
	if !params.KeyDerivationFunc.Algorithm.Equal(oidPBKDF2) {
		return nil, fmt.Errorf("unsupported PBES2 key derivation function: %v", params.KeyDerivationFunc.Algorithm)
	}
	var keyLen int
	switch {
	case params.EncryptionScheme.Algorithm.Equal(oidAES128CBC):
		keyLen = 16
	case params.EncryptionScheme.Algorithm.Equal(oidAES192CBC):
		keyLen = 24
	case params.EncryptionScheme.Algorithm.Equal(oidAES256CBC):
		keyLen = 32
	default:
		return nil, fmt.Errorf("unsupported PBES2 encryption scheme: %v", params.EncryptionScheme.Algorithm)
	}
	var iv []byte
	rest, err = asn1.Unmarshal(params.EncryptionScheme.Parameters.FullBytes, &iv)
	if err != nil || len(rest) != 0 || len(iv) != aes.BlockSize {
		return nil, errors.New("invalid AES-CBC IV")
	}
	salt, iterations, keyLength, prfOID, err := parsePBKDF2Params(params.KeyDerivationFunc.Parameters.FullBytes)
	if err != nil {
		return nil, err
	}
	if keyLength != 0 && keyLength != keyLen {
		return nil, errors.New("PBKDF2 key length does not match AES key size")
	}
	prf, err := pbkdf2PRF(prfOID)
	if err != nil {
		return nil, err
	}
	key := pbkdf2Key(password, salt, iterations, keyLen, prf)
	data := info.EncryptedData
	if len(data) == 0 || len(data)%aes.BlockSize != 0 {
		return nil, errors.New("invalid encrypted PKCS#8 ciphertext length")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	plaintext := make([]byte, len(data))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(plaintext, data)
	unpadded, err := stripPKCS7Padding(plaintext)
	if err != nil {
		return nil, err
	}
	if _, err := x509.ParsePKCS8PrivateKey(unpadded); err != nil {
		return nil, fmt.Errorf("failed to decrypt PKCS#8 private key: %w", err)
	}
	return unpadded, nil
}

func parsePBKDF2Params(data []byte) ([]byte, int, int, asn1.ObjectIdentifier, error) {
	var sequence asn1.RawValue
	rest, err := asn1.Unmarshal(data, &sequence)
	if err != nil || len(rest) != 0 || sequence.Class != asn1.ClassUniversal ||
		sequence.Tag != asn1.TagSequence || !sequence.IsCompound {
		return nil, 0, 0, nil, errors.New("invalid PBKDF2 parameters")
	}
	fields, err := parseASN1SequenceElements(sequence.Bytes)
	if err != nil || len(fields) < 2 || len(fields) > 4 {
		return nil, 0, 0, nil, errors.New("invalid PBKDF2 parameters")
	}
	if fields[0].Class != asn1.ClassUniversal || fields[0].Tag != asn1.TagOctetString || fields[0].IsCompound {
		return nil, 0, 0, nil, errors.New("invalid PBKDF2 salt")
	}
	salt := append([]byte(nil), fields[0].Bytes...)
	var iterations int
	if err := decodeASN1Int(fields[1], &iterations); err != nil || iterations <= 0 {
		return nil, 0, 0, nil, errors.New("invalid PBKDF2 iteration count")
	}
	index := 2
	keyLength := 0
	if index < len(fields) && fields[index].Class == asn1.ClassUniversal &&
		fields[index].Tag == asn1.TagInteger && !fields[index].IsCompound {
		if err := decodeASN1Int(fields[index], &keyLength); err != nil || keyLength <= 0 {
			return nil, 0, 0, nil, errors.New("invalid PBKDF2 key length")
		}
		index++
	}
	prf := oidHMACWithSHA1
	if index < len(fields) {
		if len(fields) != index+1 {
			return nil, 0, 0, nil, errors.New("invalid PBKDF2 parameters")
		}
		var algorithm algorithmIdentifier
		if err := unmarshalExactASN1(fields[index].FullBytes, &algorithm); err != nil {
			return nil, 0, 0, nil, errors.New("invalid PBKDF2 PRF")
		}
		prf = algorithm.Algorithm
		index++
	}
	if index != len(fields) {
		return nil, 0, 0, nil, errors.New("invalid PBKDF2 parameters")
	}
	return salt, iterations, keyLength, prf, nil
}

func parseASN1SequenceElements(data []byte) ([]asn1.RawValue, error) {
	var elements []asn1.RawValue
	for len(data) > 0 {
		var element asn1.RawValue
		rest, err := asn1.Unmarshal(data, &element)
		if err != nil {
			return nil, err
		}
		elements = append(elements, element)
		data = rest
	}
	return elements, nil
}

func decodeASN1Int(raw asn1.RawValue, out *int) error {
	if raw.Class != asn1.ClassUniversal || raw.Tag != asn1.TagInteger || raw.IsCompound {
		return errors.New("invalid ASN.1 integer")
	}
	return unmarshalExactASN1(raw.FullBytes, out)
}

func unmarshalExactASN1(data []byte, out any) error {
	rest, err := asn1.Unmarshal(data, out)
	if err != nil {
		return err
	}
	if len(rest) != 0 {
		return errors.New("trailing ASN.1 data")
	}
	return nil
}

func pbkdf2PRF(oid asn1.ObjectIdentifier) (func() hash.Hash, error) {
	switch {
	case oid.Equal(oidHMACWithSHA1):
		return sha1.New, nil
	case oid.Equal(oidHMACWithSHA256):
		return sha256.New, nil
	case oid.Equal(oidHMACWithSHA384):
		return sha512.New384, nil
	case oid.Equal(oidHMACWithSHA512):
		return sha512.New, nil
	default:
		return nil, fmt.Errorf("unsupported PBKDF2 PRF: %v", oid)
	}
}

func pbkdf2Key(password, salt []byte, iterations, keyLen int, newHash func() hash.Hash) []byte {
	hashLen := newHash().Size()
	blockCount := (keyLen + hashLen - 1) / hashLen
	derived := make([]byte, 0, blockCount*hashLen)
	blockIndex := make([]byte, 4)
	for block := 1; block <= blockCount; block++ {
		blockIndex[0] = byte(block >> 24)
		blockIndex[1] = byte(block >> 16)
		blockIndex[2] = byte(block >> 8)
		blockIndex[3] = byte(block)
		mac := hmac.New(newHash, password)
		mac.Write(salt)
		mac.Write(blockIndex)
		u := mac.Sum(nil)
		blockOut := append([]byte(nil), u...)
		for iteration := 1; iteration < iterations; iteration++ {
			mac = hmac.New(newHash, password)
			mac.Write(u)
			u = mac.Sum(u[:0])
			for index := range blockOut {
				blockOut[index] ^= u[index]
			}
		}
		derived = append(derived, blockOut...)
	}
	return derived[:keyLen]
}

func stripPKCS7Padding(data []byte) ([]byte, error) {
	if len(data) == 0 {
		return nil, errors.New("empty encrypted PKCS#8 plaintext")
	}
	padding := int(data[len(data)-1])
	if padding < 1 || padding > aes.BlockSize || padding > len(data) {
		return nil, errors.New("invalid encrypted PKCS#8 padding")
	}
	for _, value := range data[len(data)-padding:] {
		if int(value) != padding {
			return nil, errors.New("invalid encrypted PKCS#8 padding")
		}
	}
	return data[:len(data)-padding], nil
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
	if (proxyURL.Scheme != "http" && proxyURL.Scheme != "https") || proxyURL.Hostname() == "" {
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

var localHostPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("::/128"),
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("fe80::/10"),
}

func isLocalOrMetadataHost(host string) bool {
	lower := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if lower == "localhost" || strings.HasSuffix(lower, ".localhost") || lower == "metadata.google.internal" {
		return true
	}
	candidate := strings.TrimPrefix(strings.TrimSuffix(lower, "]"), "[")
	if candidate == "" {
		return false
	}
	addr, err := netip.ParseAddr(candidate)
	if err != nil {
		return false
	}
	addr = addr.WithZone("").Unmap()
	for _, prefix := range localHostPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}
