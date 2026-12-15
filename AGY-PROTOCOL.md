# AGY protocol contract

## Scope

The package registers only the Antigravity extension (`index.ts`):

- `stream.ts` — the `antigravity-cli` request body: system prompt, contents, thinking config, tool declarations, tool-name and tool-argument conversion.
- `tool-contracts.ts` — bidirectional OMP ↔ AGY tool contracts for `read`, `grep`, `glob`, `write` (`read_file`, `grep_search`, `find_by_name`, `write_file`).
- `wire.ts` — native schema and protobuf enum encoding; `protocol.ts` — request/cascade labels; `transport.ts` — HTTP transport; `native-http/` — Go HTTP/TLS request sidecar; `native-tls-profile/` — static agy TLS-profile extractor, shape guard and Go overlay generator; `build-native-http.ts` — Go 1.27.5 BoringCrypto sidecar build keyed to the selected agy TLS profile; `native-bridge.ts` — sidecar lifecycle, agy-change refresh and loopback endpoint; `native-identity.ts` — installed-CLI identity discovery; `native-models.ts` — account roster; `auth.ts` — consumer login/provisioning.

Verification uses loopback receivers and local fixtures only.

## Reference versions

The adapter resolves its client identity from the locally installed agy binary. The current audited identity reference is agy 1.5.31 for macOS arm64 (SHA-256 `e130e3cffb6889ae5ecde7e156f88d1cad228d453c9ee1992970f64865998dd8`). Earlier protocol observations below were captured against 1.5.29 (SHA-256 `73515a20ad4c9902aabf1bb2198099eaf1d9b5d96b700c96d16dbc166a1093a4`) and transport analysis used 1.5.27 (SHA-256 `55432efe2bd326182fcdba1d7492a31e2e5b10ce8282beee6e3951e25131ffd3`).

### 1.5.29 compatibility

- A 429 with `google.rpc.ErrorInfo.reason = NON_RETRYABLE_QUOTA_EXCEEDED` and status `RESOURCE_EXHAUSTED` stops HTTP retries. An explicit `x-should-retry` header takes precedence.
- The adapter assembles streamed `functionCall.partialArgs` before handing the call to OMP. Calls with complete `args` keep their existing behavior.
- The adapter counts `cacheWriteTokensDetails[].tokenCount` as cache writes, not ordinary input. Usage snapshots replace each other within one segment; billed usage adds across continuation segments.
- `cacheRetention: "none"` sends `request.cacheControl.mode = OFF`. The adapter does not invent a default TTL or mark message parts for caching.
- Login displays the label and description from the active tier's `quotaAccessOverride` when available. These fields describe quota access; they do not grant it or change project selection.

### Client identification

The extension derives the default CLI consumer identity from the installed agy binary instead of pinning a release string (`native-identity.ts`, exposed through `auth.ts`):

```http
User-Agent: antigravity/cli/<version> (aidev_client; os_type=darwin; arch=arm64; cl=<changelist>; auth_method=consumer)
```

`PI_AGY_PATH` overrides binary discovery; otherwise the resolver checks `agy` on `PATH`, common install locations (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`), and OMP's managed `~/.omp/antigravity-cli/bin/<version>/agy` directories (newest semver first). Without executing the CLI, it scans the binary in 4 MiB chunks with a 256-byte overlap. The version comes from the build-marker anchor `\r\x1a ,9F<SCRIPT<IFRAMERar!` (within a 64-byte lookback, scanning backward over NUL padding and a newline for the semver prefix, ignoring earlier decoy strings); only when no anchored version is present does it fall back to the standalone semver followed by `\n\0\0`. The build changelist is read from `googlefile:/google_src/files/<changelist>/depot/google3` (or the companion `changelist <cl> with baseline ...` diagnostic); a candidate is accepted only when both version and changelist parse. Results are cached per candidate path using a `dev:ino:ctimeNs:mtimeNs:size` stat key (bigint stats), so replacing or modifying the selected binary invalidates the cache. This keeps the identity current across agy version updates; the last-known fallback identity (`1.5.31` / `1044443475`) is used only when no readable binary matches. The transport build has no such fallback: it requires a readable supported agy binary or `PI_AGY_PATH` and fails otherwise.

1.5.31's formatter at `0x1020ea550` still reads the default fallback CL slot at `0x110ced980` (`0x1055e3cb0`: `1044443475`) and the version slot at `0x110cfca60` (`0x10dff1708`: `1.5.31` plus newline, trimmed by `main.newMetadata`). It retains `aidev_client`, `os_type=%s`, `arch=%s`, and `auth_method=%s`; optional `datacollection_opt_in=false` and `telemetry_force_disabled=true` attributes are appended only when the CLI's telemetry policy flags are active. The extension never sends native telemetry, so the resolver feature-detects those exact attribute literals in the selected binary and appends only the supported ones in native order (`1.5.28` has the data-collection literal only; `1.5.31` has both). This keeps the no-telemetry identity consistent as agy updates instead of hardcoding a release-dependent flag set. Optional name overrides, request-purpose fields, hub feature flags, and enterprise authentication remain outside this default consumer identity. The extension's full header is asserted at local HTTP and HTTPS receivers, with fixture coverage for version/CL updates, telemetry-attribute detection, and fallback.

### Historical 1.5.9 to 1.5.12 differences

| Area | Result |
| --- | --- |
| Generation stream | No-data idle timeout 5 min → 10 min. |
| Retry | Server-requested retry-after allowance 30 s → 4 min; mid-stream failures are newly classified as retryable. |
| HTTP contract | Unchanged in the compared functions: `POST /v1internal:streamGenerateContent?alt=sse`, HTTP/1.1-only transport, header construction, chunked generation bodies. |
| Tool contract | `functionDeclarations`, `toolConfig` and tool call/result conversion unchanged across 54 built-in tool functions. Only tool *execution* policy changed (sandbox settings/credential file read restrictions, CRLF line-ending preservation on append). |

The stream watchdog defaults to five minutes, matching agy 1.5.26's restored deadline. It guards raw response-body reads before SSE decoding, so metadata and keepalive bytes count as activity rather than requiring a text/tool delta (`ev_4d0360eb668550ddc8077b78625982aeba0ecc159653dacd1012217c20c4ac39`). The extension preserves the host's environment and per-call `streamIdleTimeoutMs` overrides, including `0`. It sets a four-minute retry-delay cap unless the caller supplies `maxRetryDelayMs`, including `0`.

### Direct CCPA compatibility

This extension sends CCPA requests, not ACP sessions. ACP additions such as `session/fork`, `autoReview`, HTTP MCP registration, and lazy MCP tool loading do not change this interface.

The agy 1.5.27 binary separates CCPA request conversion, HTTP/SSE transport, and continuation into codec, transport, and common continuation packages. The compiled outer request and response getter lists match 1.5.13. That observation does not establish byte-for-byte parity of nested schemas or payloads.

The host's user-content contract accepts text and images, not ACP audio, video, or PDF blocks. The extension sends HTTP/SSE directly and reuses the current SDK's exported Google response, continuation, retry and error helpers. It does not dispatch to the removed `google-gemini-cli` provider. Local receivers verify this request/response path; they do not establish live Google acceptance.

The dependency declarations follow `latest`; `bun.lock` records the installation tested here (OMP packages 19.4.11). SDK 19.3 removed the old Antigravity provider, OAuth policy and discovery catalog, so this extension now owns those integrations while retaining the `google-antigravity` account identity.

## HTTP transport

The CLI consumer defaults to `https://daily-cloudcode-pa.googleapis.com` and honors a nonempty `CLOUD_CODE_URL`; the extension uses that choice consistently for provisioning, discovery and default generation. Native startup passes the configured URL through `NewCLIAuthProvider` to the CCPA transport's endpoint callback. The generic transport's production fallback is not the configured CLI default or permission to retry another host. The extension does not retry an implicit sandbox endpoint.

The configured base is normalized once to remove trailing slashes. A base path is preserved, and dispatch, framing, compression and redirect replay use the same CCPA operation classifier. An account roster cannot replace a caller-selected generation endpoint.

The audited Cloud Code transport is **HTTP/1-only**: `newCloudCodeTransport` sets `Transport.Protocols` to HTTP/1, clears `TLSNextProto`, calls `stripHTTP2NextProto`, and removes `h2` from TLS ALPN. It reuses transports, raises `MaxIdleConnsPerHost` to 100, and leaves the response-header timeout at zero. Inherited defaults: 100 global idle connections, 90-second idle timeout, 30-second TCP dial timeout/keepalive interval, 10-second TLS handshake timeout. TLS config has no client session cache and no cipher/curve overrides.

The earlier raw ClientHello capture (`/tmp/hello-native.bin`) was for the native default transport's `play.googleapis.com` SNI and advertised `h2,http/1.1`; it is not the Cloud Code transport that reaches `daily-cloudcode-pa.googleapis.com`. The sidecar therefore keeps `http/1.1` ALPN for CCPA requests, matching `stripHTTP2NextProto`. A per-request `http2` flag switches the sidecar TLS ALPN to `h2,http/1.1` and enables HTTP/2 for the native OAuth userinfo request, whose reference User-Agent is `Go-http-client/2.0`.

```http
User-Agent: antigravity/cli/<version> (aidev_client; os_type=darwin; arch=arm64; cl=<client-cl>; auth_method=consumer)
Authorization: Bearer <access-token>
Content-Type: application/json
Accept-Encoding: gzip
```

The uncompressed generation body uses a `bytes.Reader` wrapped in `io.NopCloser`, which prevents the known-length/GetBody special case. This extension keeps uncompressed generation chunked over HTTP/1 and does not replay nonempty generation bodies on 307/308 redirects. Ordinary JSON control-plane and form OAuth requests have known byte lengths. `setHeaders` supplies User-Agent and adds JSON Content-Type only for POST; OAuth supplies Authorization. Bodyless operation-polling GETs have neither body nor Content-Type. Request context can additionally supply `X-Goog-Request-Reason`, `X-Aicode-Account-Track`, or an auth-gated `X-Goog-User-Project`. Empty values are omitted. No explicit Accept, X-Goog-Api-Client, X-Client-Data, or hardware-fingerprint header was found in the bounded consumer header-construction comparison.

Resolved model headers are merged with per-call headers case-insensitively, with per-call values taking precedence. Only the native context-header allowlist survives; configured public API or authorization headers do not replace the consumer credential.

### Request compression

agy 1.5.27 adds conditional `Content-Encoding: gzip` through its inference transport. The extension honors the same `AGY_GZIP_REQUEST_MIN_BYTES` environment variable for its generation endpoint. A positive decimal value enables compression at that body size; unset, invalid, or nonpositive values leave compression disabled. The native client's server-supplied threshold is not available through this extension's host contract, so this extension does not guess a default.

Eligible bodies are at most 128 MiB and must shrink by at least `max(1, floor(originalBytes / 16))` bytes. Compressed requests carry their compressed `Content-Length` instead of chunked framing. An existing `Content-Encoding` is preserved without double compression. HTTP 415 on a compressed request with no redirect followed closes the 415 response body immediately, causes one uncompressed retry, and disables compression for that host until final transport shutdown. A POST-to-GET redirect clears generated compression state so a subsequent GET 415 cannot replay the generation body. Other failures and 307/308 redirects do not replay the generation. Shutdown cancels in-flight transport work, including pending compression. Control-plane and OAuth requests are not compressed.

Craft evidence: the native override string is `ev_7697f2bb8ccfc92ceada40ba53ec6d39066f66066c81431aa70aaab1c900ac4f`; compression and HTTP 415 handling are `ev_28fdbf947e0382394a7d9cb00450046b8f6f3f9bd03c3cf2f22d460ac8a2aa1d` and `ev_b00f411254dcace923d3dd12af2749af72934bd15ec84074bdfcce2d73b1e196`. These are static observations, not a live capture of 1.5.27 request headers.

The current consumer starts `POST /v1internal:loadCodeAssist` with `{"metadata":{"ideType":"ANTIGRAVITY"}}`. If `paidTier` is absent and a project was returned, it repeats the lookup with `cloudaicompanionProject`. If `currentTier` is absent, it calls `POST /v1internal:onboardUser` with `{"tierId":"free-tier","metadata":{"ideType":"ANTIGRAVITY"}}` and polls `/v1internal/{operation.name}` about once per second. The completed operation's `response.cloudaicompanionProject.id` takes precedence over the initially loaded project. It probes access through `POST /v1internal:fetchAvailableModels` with `{"project":"<project>"}`, not a redundant final load. An explicit model probe without a project sends `{}`. Ordinary consumer model discovery does not synthesize request IDs, entitlement or location fields.

Craft evidence: configured endpoint/callback `ev_5ddbd6d442cb05d1af5d81dd76606b16217e6c0a3ee2a036a69dbd1fe5655129`, `ev_6ddce89f636dc567e966550df35939567a07bc4c226efeac20841bd3011da364`; generation path/query `ev_05ee08b65a87510173aba50dd718f52711180a2d586e48032d2fadda51b372e1`; consumer header construction `ev_13284132812da1e257d9573cdc899c48e495925b1d8effc8914a3bed6d6ff487`; provisioning caller/operation handling `ev_dd441e704fb718302b32bbd474571e038eeae7a5ee01963b2099153a094deba2`, `ev_72ba9d698d6b5a8c5fa40cd457dc8b47e3134776a2478c30ef168d22a6e668c4`, `ev_a5ec6f92a25f50c01fc63060795c4d304dc0c6c1b39261302a90d8cf1c8fc39d`. Runtime account-track overrides were not observed.

The extension's transport keeps the native contract: TLS session caching disabled; free sockets expire after 90 seconds, capped at 100 idle sockets per transport across its origins without limiting active streams; active SSE has no finite response deadline. Transport pools are keyed by a SHA-256 over the full TLS spec (CA, client cert/key/passphrase, rejectUnauthorized, serverName, verify URL), proxy mode/URL, the complete proxy environment snapshot (provider, provider-general, scheme-specific, ALL, NO_PROXY and lowercase variants), proxy-insecure flag, raw TCP/TLS timeout settings and `http2` mode. Each JavaScript `checkServerIdentity` callback gets a unique tokenized loopback verify URL, so distinct callbacks cannot share a pool. Identity approval is not a preflight: when a `checkServerIdentity` callback is configured, Go installs a `VerifyConnection` callback on the destination TLS config, so it runs during the actual destination handshake and again on every new destination connection, including redirect hops. With `rejectUnauthorized` enabled (the default), Go first verifies the certificate chain against roots/intermediates with the server-auth EKU (the callback replaces Go's built-in hostname check) and then posts `{hostname, peer:{raw}}` (base64 DER leaf) to the loopback endpoint; the extension rebuilds the `PeerCertificate` from DER with `node:crypto` `X509Certificate` and answers `{ok:true}` or `{ok:false,error:{kind,message}}`. A denial, callback error, timeout, or non-2xx response aborts the handshake; with `rejectUnauthorized: false`, chain verification is skipped but a configured identity callback still runs. The callback HTTP request is direct (no proxy), disables keep-alives, and is bounded by the TLS handshake timeout. HTTPS proxy TLS uses its own config separate from destination TLS: proxy hostname SNI, `http/1.1` ALPN, the `NODE_TLS_REJECT_UNAUTHORIZED=0` insecure switch, and custom CA roots from the request `ca` when verifying; destination TLS keeps its own SNI, ALPN (`http/1.1`, or `h2,http/1.1` for `http2`), client certificate/key, chain verification and identity callback. Proxy policy is resolved per hop on each RoundTrip (`resolveProxy`), re-evaluating scheme, `NO_PROXY`/`no_proxy`, local/metadata-host bypass, and the proxy environment order (`PI_PROXY_GOOGLE_ANTIGRAVITY`, `PI_PROXY`, scheme-specific proxy, then `ALL_PROXY`, with lowercase variants); a plain-HTTP request with a proxy is rejected. Each request attempt tracks connections dialed for it, including the proxy TCP/TLS tunnel: a failed attempt closes them and cancels its dial context, a successful attempt detaches them for pooling, and cancellation during the attempt aborts tracked connections. Direct and proxy TCP dials default to a 30-second timeout; destination and HTTPS-proxy TLS handshakes default to a 10-second timeout, overridable by positive millisecond values in `AGY_TCP_DIAL_TIMEOUT_MS` and `AGY_TLS_HANDSHAKE_TIMEOUT_MS`. Proxy CONNECT requests send the native Go default `User-Agent: Go-http-client/1.1` between `Host` and `Proxy-Authorization`. All upstream HTTP requests are executed in the Go sidecar (`native-http/main.go`): Go owns request framing, gzip request/response handling, redirects, HTTP/HTTPS CONNECT proxying, certificate verification, client certificates, connection pooling, TLS encryption and SSE streaming. `transport.ts` is reduced to OMP input/response adapters and the loopback identity-callback endpoint; there is no Node HTTPS fallback or TypeScript-side socket/request implementation. Client certificate key passphrases support legacy encrypted PEM and PKCS#8 `ENCRYPTED PRIVATE KEY` using PBES2/PBKDF2 (HMAC-SHA1/256/384/512) with AES-128/192/256-CBC. Response `Content-Encoding: gzip` decoding is lazy: status and headers are forwarded before the gzip header is parsed, and Go removes `Content-Encoding` and `Content-Length` from forwarded metadata when it wraps the response. Redirect mode `error` returns an error for redirect responses without following or replaying the request and closes the response body; stream-generation POST-to-POST redirects (307/308) are not replayed. A compressed request that receives HTTP 415 with no redirect followed closes the 415 response body immediately, marks the host compression-unsupported until sidecar shutdown, restores the original body and chunked framing, resets redirect tracking, and retries once uncompressed. The sidecar is auto-built on first use into a content-addressed cache under the platform cache directory (`~/Library/Caches/antigravity-omp/native-bridge` on macOS); concurrent cold builds share one in-flight promise. If extraction or the Go build fails, requests fail instead of falling back to Node or a stale binary; `bun run build:go` runs the same build with verbose diagnostics and exits nonzero on failure. Cancellation and final extension shutdown abort pending work and stop the sidecar.

**TLS fingerprint build:** the installed agy 1.5.31 binary reports `go1.28-20261211-RC00` with `boringcrypto`, but that internal compiler/toolchain is not embedded in the agy binary and is not publicly downloadable (public latest is Go 1.27.5). The sidecar is therefore built with public Go 1.27.5 + `GOEXPERIMENT=boringcrypto` (`go1.27.5-X:boringcrypto`) and a generated `-overlay` for `crypto/tls/handshake_client.go`; no writable patched GOROOT is needed. On Linux, the build sets `CGO_ENABLED=1` (with host `GOOS`/`GOARCH` pinned) so Go's cgo-only `crypto/internal/boring` BoringCrypto backend is compiled; a host C compiler is required and a cgo build failure fails the bridge loudly. macOS and Windows keep `CGO_ENABLED=0`. `native-tls-profile/generate.py` statically parses the selected agy binary across Mach-O thin (arm64/amd64), ELF64 PIE/static (arm64/amd64, standard relocations and Android APS2 packed relocations), and PE32+ (arm64/amd64), then derives its ClientHello profile with architecture-specific ARM64 word or AMD64 pattern analysis: cipher-suite preference and disabled/TLS1.3 sets, curve order and filtering, signature schemes, TLS versions, extension order/presence (including absence of extension 50 and ECH GREASE parameters), key-share selection, and the HPKE/GREASE structure. ELF PIE relative-relocation overlays resolve data pointers and locate moduledata text; Android packed relocations are decoded in pure Python. It emits a generated overlay that sets those fields in `makeClientHello` and reuses Go's public ECH helpers (`encodeInnerClientHello`/`generateOuterECHExt`) for a code-shaped ECH GREASE payload rather than fixed random bytes. A function-shape guard (`shapes-arm64.json` / `shapes-amd64.json`, 66 normalized digests per platform variant) rejects changed native TLS logic with a precise unsupported-shape error instead of silently shipping a stale patch; supported list/order changes are extracted automatically. Verified against the downloaded agy 1.5.31 manifest artifacts for `darwin_arm64`, `darwin_amd64`, `linux_arm64`, `linux_arm64_musl`, `linux_amd64`, `linux_amd64_musl`, `windows_arm64`, `windows_amd64`, and `android_arm64`: every binary produced the identical profile (no live Google server request was made). Verified profile for agy 1.5.31: ciphers `c02b c02f c02c c030 cca9 cca8 c009 c013 c00a c014 1301 1302 1303`; groups `4588,4587,4589,24,25,29,23`; signatures `0904 0905 0906 0804 0403 0807 0805 0806 0401 0501 0601 0503 0603`; versions `0304 0303`; extensions `11,65281,23,18,65037,5,10,13,16,43,51`; ECH GREASE 314 bytes; key shares `4588/1216`, `24/97`. `build-native-http.ts` builds asynchronously; concurrent cold callers share one in-flight promise, which is cleared when the build settles. The build cache is keyed on the agy binary identity (path/realpath/dev/ino/ctime/mtime/size), extracted profile hash, Go toolchain and flags (`PI_AGY_GO_TOOLCHAIN ?? go1.27.5`, Go version, platform/arch, `GOEXPERIMENT=boringcrypto`, `CGO_ENABLED`, `GOTOOLCHAIN=local`, `GOPROXY=off`) and content hashes of the bridge/overlay sources (`build-native-http.ts`, `native-identity.ts`, `native-http/main.go`, `go.mod`, `inspect_tls.py`, `profile.py`, `shape.py`, `generate.py`, `shapes-arm64.json`, `shapes-amd64.json`). Source changes are detected by a SHA-256 signature over each source file's `dev/ino/ctimeNs/mtimeNs/size` stats plus the toolchain inputs: an unchanged signature reuses the cached code key without rehashing, while changed stats rehash file contents and changed contents produce a new build key. A manifest in the cache is checked on each bridge start, so replacing or updating the selected agy binary re-extracts and rebuilds (or reuses the same content-addressed binary when the profile is unchanged), while a selected-binary change during extraction aborts the build. A readable supported agy binary (`PI_AGY_PATH` overrides discovery) is required; `bun run build:go` runs the build verbosely for extraction/build diagnostics and exits nonzero on failure. CCPA requests intentionally advertise only `http/1.1` ALPN per the audited Cloud Code HTTP/1 transport (`stripHTTP2NextProto`), while the per-request `http2` mode used by OAuth userinfo advertises `h2,http/1.1` matching the raw native default transport. Both variants keep the same extracted cipher/group/signature/extension/ECH profile; the `native-bridge.test.ts` captures verify the `http/1.1` and `h2,http/1.1` ALPN variants. This reproduces the observed ClientHello fields rather than running Google's internal toolchain. Identity fields (`version`, `cl`, telemetry attributes) are resolved separately from the selected agy binary and auto-follow updates as well. Version extraction uses the build marker `\r\x1a ,9F<SCRIPT<IFRAMERar!` with its preceding newline-terminated, NUL-padded semver prefix, so earlier decoy version strings in Linux/Windows/Android binaries are ignored, and falls back to the standalone marker only when no anchor is present (all nine 1.5.31 artifacts resolve `1.5.31` / `1044443475`); results are cached per candidate path by `dev:ino:ctimeNs:mtimeNs:size`. Certificate checks remain enabled; there is no Node HTTPS fallback.

A logical generation retains its originating transport lifetime across discovery, retry waits and continuation legs. On session shutdown, the extension calls the public `context.abort()` only for a selected Antigravity model. OMP's owning agent signal then cancels initial credential resolution and SDK credential retries as well as the adapter, even if a new registration replaces it.

## OAuth

The extension configures the audited consumer client ID and installed-application secret itself; the current SDK no longer supplies a `google-antigravity` auth policy. The secret is not reproduced here. The authorization-code flow uses:

- Authorization endpoint: `https://accounts.google.com/o/oauth2/auth`.
- Redirect: `http://localhost:<ephemeral-port>/auth/callback`.
- `response_type=code`, `access_type=offline`, `prompt=consent`, random state, and PKCE S256. The token exchange includes `code_verifier`.
- Scopes, in order: `https://www.googleapis.com/auth/cloud-platform`, `https://www.googleapis.com/auth/userinfo.email`, `https://www.googleapis.com/auth/userinfo.profile`, `https://www.googleapis.com/auth/cclog`, `https://www.googleapis.com/auth/experimentsandconfigs`, `https://www.googleapis.com/auth/aicode`.
- Token endpoint: `https://oauth2.googleapis.com/token`. The recovered OAuth endpoint has `AuthStyle=1` (credentials in the form body). Token exchange and refresh requests set `User-Agent: Go-http-client/1.1`.
- User identity: best-effort `GET https://www.googleapis.com/oauth2/v2/userinfo` with bearer authorization and the native reference's `User-Agent: Go-http-client/2.0`. It sets the per-request `http2` flag so the Go sidecar advertises `h2,http/1.1` and negotiates HTTP/2, matching the native default transport's protocol; token exchange and refresh remain HTTP/1.1 with `Go-http-client/1.1`.

The extension reuses OMP's bundled OAuth callback flow and PKCE generator for the localhost listener, state validation and cancellation. It supplies the consumer authorization URL, token exchange and refresh without importing the unbundled registry engines. Login requires explicit interactive account-risk acknowledgement before supplying an authorization URL and performs consumer project provisioning. It does not execute agy or ACP.

Run `bun install` in the extension checkout before loading it, including when linked from `~/.omp/agent/extensions`. Keep its local `node_modules` for SDK exports that are not bundled with OMP. `omp models google-antigravity --no-extensions -e ./index.ts --json` lists models without a generation request, but signed-in accounts still require online model discovery.

The extension imports the published SDK modules directly. The [19.4.11 loader](https://github.com/can1357/oh-my-pi/blob/v19.4.11/packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts) rewrites host-known Pi imports to bundled modules and resolves remaining package dependencies through their exports. There is no separate runtime/type adapter or relative import into SDK source files.

The CLI also contains enterprise/WIF, ADC, remote authentication and API-key paths. This change aligns the existing consumer OAuth provider; those separate authentication products were not implemented or exercised.

## Account quota

The usage adapter calls `POST /v1internal:retrieveUserQuotaSummary` with `{"project":"<project>"}` over the existing consumer transport. OMP supplies each signed-in account's OAuth credential and project through `registerProvider(..., { usage })`. The adapter reads quota only; it does not claim banked resets.

The response can contain top-level `buckets` and `groups[].buckets`. Each bucket can carry `bucketId`, `displayName`, `window`, one of `remainingFraction` or `remainingAmount`, and a protobuf Timestamp `resetTime`. The adapter displays grouped buckets once, skips disabled buckets, and does not assume a unit for `remainingAmount`.

Craft evidence: the request project and RPC call are `ev_503de34558836af93f6773aee42b556652b4bec2c08cee7dbff38b90d827ee0b` and `ev_23e4b7341aad2d6bc72882952854e3b10b7f9a9221d4b01dc95c27602284224e`. The response descriptors are `ev_617f1801ef4aa4e9f40ec1ab8283950b40be055287d4f36ea07b24a5efdc2f16` and `ev_625992ddcee0f010f6e478a250152c5bb936bf87b0d377738a8f4c9faadd1150`. These are static observations.

## Generation JSON

`POST /v1internal:streamGenerateContent?alt=sse` has these top-level fields:

```json
{
  "project": "<discovered-project>",
  "model": "<serving-model-id>",
  "userAgent": "antigravity",
  "requestType": "agent",
  "requestId": "agent/<cascade-id>/<timestamp>/<trajectory-id>/<step>",
  "request": {
    "sessionId": "-3750763034362895579",
    "labels": {
      "cascade_id": "<cascade-id>",
      "root_cascade_id": "<cascade-id>",
      "trajectory_id": "<trajectory-id>",
      "request_id": "<trajectory-id>-<request-index>",
      "last_step_index": "<step-minus-one>",
      "model_enum": "<roster-model-enum>",
      "used_claude": "false",
      "used_claude_conservative": "false",
      "used_non_gemini_model": "false"
    },
    "contents": [{ "role": "user", "parts": [{ "text": "<prompt>" }] }],
    "systemInstruction": { "role": "user", "parts": [{ "text": "<system>" }] },
    "generationConfig": { "thinkingConfig": {} }
  }
}
```

This illustrates the envelope, not a runnable prompt. Session ID is the signed decimal FNV-1a offset basis from an empty session-source slot. A primary conversation repeats its cascade as root; an explicit parent root is preserved for child conversations. Trajectory IDs, step counters and labels come from OMP's request builder and session context.

The standalone builder sets `requestType: "agent"` before optional payload hooks. Effort selection uses live routed capabilities; its resolved level is serialized as the CCPA enum, including `XHIGH`, rather than the public Gemini API's lowercase spelling.

`toolConfig` is omitted when no explicit choice was supplied. Explicit `auto` sends `VALIDATED` for native Gemini targets, using the account roster's `modelProvider` and `apiProvider`, and `AUTO` otherwise. Numeric values and exact protobuf enum names are recognized. The native `InferAPIProviderFromModelName` exceptions can resolve Anthropic/OpenAI names when a Google-family API provider was supplied; the extension mirrors those exact rules, not a new Gemini-name taxonomy. Opaque names such as hydrogen, neon and carbon retain their metadata-based classification. Explicit `required` sends `ANY`, `none` sends `NONE`, and a named function sends `ANY` with `allowedFunctionNames`. These explicit settings remain present even without tool declarations. Sampling parameters, `userPromptId` and opt-in `enabledCreditTypes` are absent.

The captured Gemini 3.8 Flash Low request has `maxOutputTokens: 65536` and `thinkingConfig: {"includeThoughts":true,"thinkingLevel":"LOW"}`; the model 4.6 has `maxOutputTokens: 64000` and `thinkingConfig: {"includeThoughts":true,"thinkingBudget":1024}`. These values belong to roster/model selection rather than global constants.

### Request derivation in the extension

`index.ts` registers the stable `antigravity-cli` API, including for cached models in one-shot CLI loading without session events. `stream.ts` builds the native request from original options, messages and tool schemas, sends it through the native HTTP transport and feeds decoded CCPA responses to the SDK's public Google stream helpers.

The public model catalog unions reasoning support and effort tiers across signed-in accounts. Generation still uses the selected account's own live routes and metadata; public capabilities do not become another account's wire rows.

The model-modifier bootstrap references only a genuine discovered row's ID and name, so it does not become a permanent override of discovered limits. Cached models keep the stable API without a rebinding layer. Cached public metadata does not replace the lazy account-specific wire probe.

`native-models.ts` retains the successful `fetchAvailableModels` response by authorization header and normalized endpoint. The startup refresh uses `online` mode: the normalized disk cache lacks the raw native fields (`ApiProvider`, `MinThinkingBudget`, `SupportsThoughtCirculation`) even when its TTL is valid. A lazy generation probe uses the caller's fetch implementation and preserves authentication refusals for the host's refresh/rotation logic. A missing row stops generation instead of guessing an opaque model enum or using another account or endpoint's metadata. Hydrogen tiered aliases route each effort to an advertised member.

The **actual CLI caller always forces typed schemas**, including Gemini 4 and unknown providers. At `0x101fa6740` it constructs the `BuildRequest` config at `sp+0x98`; at `0x101fa67c8–67d4` it unconditionally sets `config+0x88` to true before calling the codec. The codec's generic JSON-default branch is therefore not the CLI contract. `stream.ts` makes one unconditional typed call rather than selecting a format from provider or model names. Craft evidence: `ev_3c3a728c198c108816489fc776beb467215d9c05c730817c9cfa03d2281af6bb`.

The typed conversion emits `parameters` and preserves `title`, explicit `nullable=true`, `propertyOrdering`, `example`, and property-count bounds. Required names are deduplicated after checking the converted properties. Enum strings survive; numbers and booleans become strings, while nulls and containers are omitted. Positive length, item, and property bounds truncate to int64 decimal strings and saturate at the positive int64 limit. JSON-only combiners, references and arbitrary schema keywords are not invented as typed fields.

The low-level codec also supports a JSON path for `parametersJsonSchema`; it is tested separately and is not selected by this CLI adapter. That path preserves JSON types, combiners, references and arbitrary values, deduplicating only schema-position string `required` entries. Both formats preserve legal own property names such as `__proto__` without prototype mutation. The low-level serializer preserves a supplied `responseJsonSchema`, omitting an empty object. The host's `Tool` interface does not expose a response-schema declaration, so ordinary tools do not synthesize one.

For thinking levels `EXTRA_HIGH=5` and `MAX=6`, populated protobuf enums use numbers; `XHIGH=7` retains names. JSON Schema contents and arbitrary JSON function arguments, responses, defaults, and examples are not enum-rewritten.

History replay follows the native message-signature rule: select the first non-thought, non-call part, then the first call, then the first part, without overwriting an existing signature there. Gemini's fallback marker applies only to its first tool call when no call previously had a signature and that first call remains unsigned after message-signature attachment. Disabled thinking emits explicit `includeThoughts: false`; an empty tool list is omitted.

The newer codec supports internal structured tool responses and a custom `ModelInfo.ToolResponseKey`. The current host does not expose the former, and the native CLI roster converter does not populate the latter from the raw roster field. Tool-result `details` remain metadata, not fabricated structured output. Existing `output`/`error` wrappers, call IDs, result grouping, and text/image replay remain in use. ACP lifecycle, unsupported media contracts, native tool executors, and the unused internal `interimResponse` field are not added to this CCPA adapter.

The selected account roster key is the generation model ID. `ModelDetailsToModelInfo` puts it in `ModelName`, leaves `ChatModelName` unset, and stores `VertexModelId` separately; a raw vertex ID is not a wire-model override. The native effective API provider also determines tool-result role: Anthropic Vertex uses `user`, otherwise `model`. Craft evidence: `ev_bfd7cbc26737d5f5ab832bf667834bb0a4756c3772989e6cbd50e65913705e01`, `ev_bb7baa1ac00a6ad2aaab396ceac2a82421c1934219ce7afaa7c4b40ae9b6a9d4`, `ev_24ebafcaaa55c9decdf8d25a541afcb1b73bf4477f4f556bffc6a5f99ad728e6`.

### Response continuation

CCPA SSE wraps the Google response under `response`. On a continuation token, the next segment keeps the envelope and inner request identity, adds `request.continuationToken`, and receives a fresh outer UUIDv4 `requestId`. Transport retries within that segment reuse its UUID. The next logical call keeps the trajectory and records the preceding `response.responseId` as `labels.last_execution_id`. Usage is accumulated across completed segments.

Before each empty-output retry wait, the SDK's `onProviderRetry` observer is notified. After a successful wait, the discarded attempt's usage is reported through `onDiscardedAttempt` rather than overwritten or merged into the replacement output. A cancelled wait retains that usage on the terminal result.

The first-event deadline is floored by the resolved idle budget unless explicitly overridden. Once HTTP error status and headers are known, an unreadable diagnostic body or its internal deadline does not erase authentication recovery; caller and originating-lifecycle cancellation remain cancellation.

Craft evidence: the CCPA opener leaves the ID generator unset, the common continuation constructor installs `uuid.NewString`, and `openNextContinuationLeg` calls it before its retry loop (`ev_4151d4fbf12d4e2c826302aebfb9811c147876c67d36f67eaaf38bc4411d396c`, `ev_b6dd8a457b436f6a0c808a14dec9776a1253d219690162cb1d9ba4c7364f6e1a`, `ev_29f0d0e3dfb6e353d9c33ec49dedab6e8ebd3ff53d74f8830008e49907cdef10`, `ev_789fa670a92475ad1585d00f2c7b88452c318777298e99ab42fd25619b8d5f40`). The clone sets outer `requestId` and nested continuation bytes without replacing other request fields (`ev_052d9a0d227168604709c9dd2f5b02bfd9ffec6e48cf62772f2c9abb325e9760`).

## Tool names and contracts

Server-visible tool names are adapted: `read` → `read_file`, `bash` → `run_command`, `eval` → `run_workflow`, `todo` → `update_steps`, `write` → `write_file`, `edit` → `edit_file`, `task` → `invoke_subagent`, `web_search` → `search_web`, `ask` → `ask_question`. The `eval` and `todo` aliases change only names, not their input schemas, code, plan operations, or execution behavior. `apply_patch` → `edit_file` applies only when `edit` is absent. Each request derives a reversible map from declarations, historical assistant calls and any named choice; original names reserve their identity, so an occupied alias conservatively leaves the OMP name unchanged rather than merging tools. Unknown/custom/MCP names stay unchanged. Declarations, historical calls, ID-paired responses and explicit allowed names use this map; all streamed partials, completed calls and final/error messages restore OMP names.

Contracted tools (`read`, `grep`, `glob`, `write`) keep their OMP declarations for host features such as `xd://` and regex searches. They additionally declare `read_file`, `grep_search`, `find_by_name`, or `write_file` when the native name is unoccupied and the route can supply the host's required arguments. Device-only or description-pruned `write` stays on the OMP route. Native declarations preserve the host's `i` field when present. Calls that fail native validation become OMP argument errors without reaching execution; local native searches use a checked canonical target. Replay uses the native name only when its arguments still meet the native contract, and only known native reads are re-encoded as `read_file`. Otherwise the OMP name and arguments remain paired with the response. All other tools keep names-only compatibility.

## System prompt and tool inventory

For all `google-antigravity` models using the agent stream, the default OMP role uses the AGY preset vendored in [`prompts/agy.ts`](prompts/agy.ts) from [OMP Superkit `2795c12`](https://github.com/dbc-hbin/omp-superkit/blob/2795c128f238cb222b49079193664f5756ba2f37/prompts/agy.ts). Superkit is not a runtime dependency. An already-rendered AGY preset is kept; another marked Superkit profile is replaced without losing its delegated execution rules. An explicit custom system prompt does not receive the default preset.

The host's compact or inline tool inventory is built from the final `request.tools[].functionDeclarations` after the awaited payload hook. Names and descriptions therefore match the translated tools on the wire, including both routes for contracted tools where available. Host policy, skills, project context and specialist assignments are not rewritten by this projection.

System-prompt branding is applied only after the caller's awaited `onPayload` hook has finished. The host's `⁂ Role` introduction changes from `You are omp's trusted coding assistant.` to `You are Antigravity's trusted coding assistant.` in the outgoing `request.systemInstruction` only. Known ULW preset introductions beginning `You are omp, a coding agent` and the `OMP todo updates` / `OMP shell execution` headings receive the same branding; model names, specialist roles and all following instructions stay intact. The original context and hook-owned objects are not mutated. Commands, paths, package names, workflow and safety instructions, user messages and tool descriptions are not globally searched or rewritten.

## Device identifiers

The recovered CCPA outer/nested request types and analyzed builder/header paths do not attach hardware or installation metadata. The session helper hashes an input string with FNV-1a64; it does not query hardware. CLI `setUpInstallationID` reads or creates a random UUIDv4 in `~/.gemini/antigravity-cli/installation_id` (under configurable app-data roots), and error diagnostics serialize that UUID as `AntigravityExtension.installation_id` field 5 to the separate CEL/Clearcut path targeting `https://play.googleapis.com/log`.

Analytics additionally copy `Metadata.DeviceFingerprint` into `extras["machineId"]`; this is a different field from the installation UUID. A linked OTel Darwin collector can query `IOPlatformUUID`; its execution/transmission in the CLI was not established, and the recovered default detector list does not include host-ID collection. A generation prompt section can conditionally include the OS hostname, while remote control has its own hostname-derived instance name. Neither flag activation nor universal identifier absence is claimed.

No installation UUID, hardware UUID, hostname, or credential value was queried or copied into the extension. The extension retains its actual OS/architecture and established session contract; it does not manufacture analytics or remote-control requests.

## Verification

Build the profile-derived Go sidecar with `bun run build:go` (requires a readable supported agy binary or `PI_AGY_PATH`, Python 3 for static extraction, and the cached Go 1.27.5 toolchain; it prints verbose extraction/build diagnostics and exits nonzero on failure). Run the affected transport and stream callers with `bun test native-identity.test.ts native-bridge.test.ts transport.test.ts stream-recovery.test.ts stream.test.ts extension.test.ts protocol.test.ts oauth.test.ts`, the Go sidecar unit tests with `cd native-http && go test ./...`, and the platform profile comparison with `AGY_PLATFORM_BINARIES=/tmp/agy-platforms bun test native-platform.test.ts` (without `AGY_PLATFORM_BINARIES`, `native-platform.test.ts` still runs the unsupported-format rejection test and skips the platform-binary comparison). Then run `bun run check` and `bun run lint`. These checks use local fixtures, not a live generation request.

`stream-recovery.test.ts` uses loopback receivers with external sends blocked: the default five-minute SSE idle deadline, explicit ten-minute and disabled deadlines, caller retry-delay caps, immediate 429 recovery, no replay past the default four-minute cap, no retry of terminal HTTP 403 responses, and EOF without a final SSE event reported as an error after delivering partial text.
