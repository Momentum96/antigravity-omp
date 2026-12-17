import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { randomBytes, X509Certificate } from "node:crypto";
import type * as tls from "node:tls";
import { ensureNativeBridgePort, shutdownNativeBridge } from "./native-bridge";
import { requestGzipMinimum } from "./native-config-store";

type BridgeFetchInit = BunFetchRequestInit & { http2?: boolean };

interface BridgeErrorMeta {
  kind?: string;
  message?: string;
  code?: string;
}

interface BridgeTlsSpec {
  ca?: string[];
  cert?: string;
  key?: string;
  passphrase?: string;
  rejectUnauthorized?: boolean;
  serverName?: string;
  verifyUrl?: string;
}

interface BridgeResponseMeta {
  status: number;
  headers?: Array<[string, string]>;
  url?: string;
  redirected?: boolean;
  wireBytes?: number;
  error?: BridgeErrorMeta;
}

interface ProxyEnvSnapshot {
  provider: string;
  providerGeneral: string;
  https: string;
  httpsLower: string;
  http: string;
  httpLower: string;
  all: string;
  allLower: string;
  noProxy: string;
  noProxyLower: string;
}

const bridgeFetch = globalThis.fetch.bind(globalThis);
let transportLifetime = new AbortController();

async function pem(
  value: Bun.TLSOptions["ca"],
): Promise<string | Buffer | Array<string | Buffer> | undefined> {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  return Promise.all(
    values.map(async (entry) => {
      if (typeof entry === "string") return entry;
      if (entry instanceof Blob) return Buffer.from(await entry.arrayBuffer());
      if (ArrayBuffer.isView(entry))
        return Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength);
      return Buffer.from(entry);
    }),
  );
}

async function pemList(value: Bun.TLSOptions["ca"]): Promise<string[] | undefined> {
  const normalized = await pem(value);
  if (normalized === undefined) return undefined;
  const list = Array.isArray(normalized) ? normalized : [normalized];
  return list.map((entry) => (typeof entry === "string" ? entry : Buffer.from(entry).toString("utf8")));
}

function proxyEnvSnapshot(): ProxyEnvSnapshot {
  return {
    provider: process.env.PI_PROXY_GOOGLE_ANTIGRAVITY ?? "",
    providerGeneral: process.env.PI_PROXY ?? "",
    https: process.env.HTTPS_PROXY ?? "",
    httpsLower: process.env.https_proxy ?? "",
    http: process.env.HTTP_PROXY ?? "",
    httpLower: process.env.http_proxy ?? "",
    all: process.env.ALL_PROXY ?? "",
    allLower: process.env.all_proxy ?? "",
    noProxy: process.env.NO_PROXY ?? "",
    noProxyLower: process.env.no_proxy ?? "",
  };
}

function makeBridgeError(meta: BridgeErrorMeta | undefined): Error {
  const message = meta?.message ?? "Antigravity request failed.";
  const error = meta?.kind === "type" ? new TypeError(message) : new Error(message);
  if (meta?.code) Object.assign(error, { code: meta.code });
  return error;
}

type IdentityCheck = (hostname: string, cert: tls.PeerCertificate) => Error | undefined;

interface IdentityCallbackErrorPayload {
  kind: "type" | "error";
  message: string;
  code?: string;
}

interface IdentityCallbackRegistration {
  check: IdentityCheck;
  token: string;
  active: number;
}

const IDENTITY_CALLBACK_PREFIX = "/identity/";
let identityCallbackServer: Bun.Server<undefined> | undefined;
let identityCallbackPort: number | undefined;
let identityCallbackTokens = new WeakMap<IdentityCheck, IdentityCallbackRegistration>();
let identityCallbackHandlers = new Map<string, IdentityCallbackRegistration>();

function identityCallbackError(
  error: string | IdentityCallbackErrorPayload,
  status = 200,
): Response {
  const payload = typeof error === "string" ? { kind: "error" as const, message: error } : error;
  return new Response(
    JSON.stringify({ ok: false, error: payload }),
    { status, headers: { "content-type": "application/json" } },
  );
}

function identityCallbackFailure(error: unknown): IdentityCallbackErrorPayload {
  if (!(error instanceof Error)) return { kind: "error", message: String(error) };
  const payload: IdentityCallbackErrorPayload = {
    kind: error instanceof TypeError ? "type" : "error",
    message: error.message,
  };
  const code = "code" in error ? error.code : undefined;
  if (typeof code === "string" && code.length > 0) payload.code = code;
  return payload;
}

function parseCertificateName(value: string): tls.Certificate {
  const result: tls.Certificate = {};
  const trimmed = value.trim();
  const entries =
    trimmed.startsWith("/") && !trimmed.includes("\n")
      ? trimmed.split("/").slice(1)
      : trimmed.includes("\n")
        ? trimmed.split(/\r?\n/)
        : trimmed.split(/,\s*(?=[A-Za-z][A-Za-z0-9.]*=)/);
  for (const entry of entries) {
    const line = entry.trim();
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const entryValue = line.slice(separator + 1).trim();
    if (!key || !entryValue) continue;
    const current = result[key];
    if (current === undefined) result[key] = entryValue;
    else if (Array.isArray(current)) current.push(entryValue);
    else result[key] = [current, entryValue];
  }
  return result;
}

function identityPeerCertificate(raw: string): tls.PeerCertificate {
  const der = Buffer.from(raw, "base64");
  if (der.length === 0) {
    throw new Error("Antigravity TLS identity callback received an empty certificate.");
  }
  const certificate = new X509Certificate(der);
  return {
    ca: certificate.ca,
    raw: der,
    subject: parseCertificateName(certificate.subject),
    issuer: parseCertificateName(certificate.issuer),
    subjectaltname: certificate.subjectAltName ?? "",
    valid_from: certificate.validFrom,
    valid_to: certificate.validTo,
    serialNumber: certificate.serialNumber,
    fingerprint: certificate.fingerprint,
    fingerprint256: certificate.fingerprint256,
    fingerprint512: certificate.fingerprint512,
  };
}

async function handleIdentityCallback(request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const token = pathname.startsWith(IDENTITY_CALLBACK_PREFIX)
    ? pathname.slice(IDENTITY_CALLBACK_PREFIX.length)
    : "";
  const registration = token ? identityCallbackHandlers.get(token) : undefined;
  if (!registration) return identityCallbackError("Antigravity TLS identity callback is unknown.", 404);
  if (request.method !== "POST") return identityCallbackError("POST required.", 405);
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return identityCallbackError("Antigravity TLS identity callback received invalid JSON.", 400);
  }
  if (typeof payload !== "object" || payload === null) {
    return identityCallbackError("Antigravity TLS identity callback received an invalid payload.", 400);
  }
  const hostname = "hostname" in payload ? payload.hostname : undefined;
  if (typeof hostname !== "string") {
    return identityCallbackError("Antigravity TLS identity callback requires a hostname.", 400);
  }
  const peer = "peer" in payload ? payload.peer : undefined;
  if (
    typeof peer !== "object" ||
    peer === null ||
    !("raw" in peer) ||
    typeof peer.raw !== "string"
  ) {
    return identityCallbackError("Antigravity TLS identity callback requires a peer certificate.", 400);
  }
  const raw = peer.raw;
  let certificate: tls.PeerCertificate;
  try {
    certificate = identityPeerCertificate(raw);
  } catch (error) {
    return identityCallbackError(error instanceof Error ? error.message : String(error));
  }
  let result: Error | undefined;
  try {
    result = registration.check(hostname, certificate);
  } catch (error) {
    return identityCallbackError(identityCallbackFailure(error));
  }
  if (result) {
    return identityCallbackError(identityCallbackFailure(result));
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function acquireIdentityCallback(check: IdentityCheck): { url: string; release: () => void } {
  if (!identityCallbackServer || identityCallbackPort === undefined) {
    identityCallbackHandlers = new Map();
    identityCallbackTokens = new WeakMap();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: handleIdentityCallback,
    });
    const port = server.port;
    if (port === undefined) {
      void Promise.resolve(server.stop(true)).catch(() => {});
      throw new Error("Antigravity TLS identity callback server did not bind a loopback port.");
    }
    if (typeof server.unref === "function") server.unref();
    identityCallbackServer = server;
    identityCallbackPort = port;
  }
  let registration = identityCallbackTokens.get(check);
  if (!registration) {
    registration = { check, token: randomBytes(16).toString("hex"), active: 0 };
    identityCallbackTokens.set(check, registration);
  }
  identityCallbackHandlers.set(registration.token, registration);
  registration.active += 1;
  const activeRegistration = registration;
  let released = false;
  return {
    url: `http://127.0.0.1:${identityCallbackPort}${IDENTITY_CALLBACK_PREFIX}${activeRegistration.token}`,
    release: () => {
      if (released) return;
      released = true;
      activeRegistration.active -= 1;
      if (activeRegistration.active > 0) return;
      if (identityCallbackHandlers.get(activeRegistration.token) === activeRegistration) {
        identityCallbackHandlers.delete(activeRegistration.token);
      }
    },
  };
}

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () =>
    reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  signal.addEventListener("abort", onAbort, { once: true });
  promise.then(resolve, reject);
  try {
    if (signal.aborted) onAbort();
    return await raced;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function postBridge(
  port: number,
  path: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<Response> {
  try {
    const requestInit: BunFetchRequestInit & { timeout?: number | false } = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
      timeout: false,
    };
    return await bridgeFetch(`http://127.0.0.1:${port}${path}`, requestInit);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    throw error;
  }
}

/** CCPA operations can follow a configured endpoint base path. */
export function ccpaOperation(url: URL): string | undefined {
  const offset = url.pathname.lastIndexOf("/v1internal");
  if (offset === -1) return undefined;
  const path = url.pathname.slice(offset);
  return /^\/v1internal(?:[:/]|$)/.test(path) ? path : undefined;
}

/** Capture the lifetime for a generation spanning multiple HTTP attempts. */
export function getAntigravityTransportSignal(): AbortSignal {
  return transportLifetime.signal;
}

/** Cancels pending work and stops the Go sidecar at final extension shutdown. */
export function closeAntigravityTransport(): void {
  transportLifetime.abort();
  transportLifetime = new AbortController();
  identityCallbackHandlers = new Map();
  identityCallbackTokens = new WeakMap();
  const server = identityCallbackServer;
  identityCallbackServer = undefined;
  identityCallbackPort = undefined;
  if (server) {
    try {
      void Promise.resolve(server.stop(true)).catch(() => {});
    } catch {
      // The callback server is best-effort cleanup during final shutdown.
    }
  }
  shutdownNativeBridge();
}

/** Native Go transport; OMP-level input validation and result wrapping only. */
export const antigravityFetch: FetchImpl = async (input, init) => {
  if (input instanceof Request)
    throw new TypeError("Antigravity transport requires a string or URL.");
  const url = new URL(input);
  const options: BridgeFetchInit = {
    ...init,
    signal: init?.signal
      ? AbortSignal.any([init.signal, transportLifetime.signal])
      : transportLifetime.signal,
  };
  const signal = options.signal ?? transportLifetime.signal;
  const http2 = options.http2 === true;
  const method = options.method ?? "GET";
  const body = options.body;
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8")
    : body instanceof Uint8Array ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    : body instanceof ArrayBuffer ? Buffer.from(body)
    : undefined;
  if (method === "GET" ? body !== undefined : method !== "POST" || !bytes) {
    throw new TypeError("Antigravity transport requires a string/binary POST body or a bodyless GET.");
  }
  if (options.unix || options.session)
    throw new TypeError("Unix sockets and fetch sessions are unsupported.");
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new TypeError("Antigravity transport requires HTTP or HTTPS.");

  const explicitProxy = options.proxy;
  if (
    explicitProxy !== undefined &&
    explicitProxy !== false &&
    typeof explicitProxy !== "string" &&
    !(explicitProxy instanceof URL)
  ) {
    throw new TypeError("Antigravity transport requires a proxy URL or false.");
  }
  if (explicitProxy === "") throw new TypeError("Use false to explicitly disable the proxy.");
  let proxyMode: "default" | "direct" | "url" = "default";
  let proxyUrl = "";
  if (explicitProxy === false) proxyMode = "direct";
  else if (explicitProxy !== undefined) {
    proxyUrl = explicitProxy.toString();
    let parsed: URL;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      throw new TypeError("Antigravity transport supports HTTP and HTTPS CONNECT proxies.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new TypeError("Antigravity transport supports HTTP and HTTPS CONNECT proxies.");
    proxyMode = "url";
  }

  const headers: Array<[string, string]> = [];
  new Headers(options.headers).forEach((value, name) => {
    headers.push([name, value]);
  });
  const bodyBase64 = bytes?.toString("base64");
  signal.throwIfAborted();

  const ca = await pemList(options.tls?.ca);
  const cert = await pemList(options.tls?.cert);
  const key = await pemList(options.tls?.key);
  signal.throwIfAborted();
  const serverName = options.tls?.serverName ?? options.tls?.servername;
  const checkServerIdentity = options.tls?.checkServerIdentity;
  const proxyEnv = proxyEnvSnapshot();
  const proxyInsecure = process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0";
  signal.throwIfAborted();
  const port = await awaitWithSignal(ensureNativeBridgePort(), signal);
  signal.throwIfAborted();
  if (!port) throw new Error("Antigravity Go transport is unavailable.");

  const identityLease = checkServerIdentity ? acquireIdentityCallback(checkServerIdentity) : undefined;
  const tlsSpec: BridgeTlsSpec = {
    ...(ca ? { ca } : {}),
    ...(cert ? { cert: cert.join("\n") } : {}),
    ...(key ? { key: key.join("\n") } : {}),
    ...(options.tls?.passphrase !== undefined ? { passphrase: options.tls.passphrase } : {}),
    ...(options.tls?.rejectUnauthorized !== undefined
      ? { rejectUnauthorized: options.tls.rejectUnauthorized }
      : {}),
    ...(serverName ? { serverName } : {}),
    ...(identityLease ? { verifyUrl: identityLease.url } : {}),
  };

  // The Go bridge completes TLS handshakes and redirect callbacks before it returns headers.
  const local = await postBridge(
    port,
    "/execute",
    {
      url: url.href,
      method,
      headers,
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      proxyMode,
      ...(proxyMode === "url" ? { proxyUrl } : {}),
      proxyEnv,
      tls: tlsSpec,
      ...(typeof options.redirect === "string" ? { redirect: options.redirect } : {}),
      proxyInsecure,
      ...(http2 ? { http2: true } : {}),
      gzipMinimum: requestGzipMinimum(headers),
      tcpDialTimeoutMs: process.env.AGY_TCP_DIAL_TIMEOUT_MS ?? "",
      tlsHandshakeTimeoutMs: process.env.AGY_TLS_HANDSHAKE_TIMEOUT_MS ?? "",
    },
    signal,
  ).finally(() => identityLease?.release());
  const encoded = local.headers.get("x-agy-meta");
  if (!encoded) {
    await local.body?.cancel();
    throw new Error("Antigravity Go bridge returned no response metadata.");
  }
  let meta: BridgeResponseMeta;
  try {
    meta = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as BridgeResponseMeta;
    if (meta.wireBytes !== undefined && (!Number.isSafeInteger(meta.wireBytes) || meta.wireBytes < 0)) {
      throw new TypeError("Invalid request byte count.");
    }
  } catch {
    await local.body?.cancel();
    throw new Error("Antigravity Go bridge returned invalid response metadata.");
  }
  if (meta.error) {
    await local.body?.cancel();
    throw makeBridgeError(meta.error);
  }
  const responseHeaders = new Headers();
  for (const [name, value] of meta.headers ?? []) responseHeaders.append(name, value);
  let response: Response;
  if (meta.status === 204 || meta.status === 304) {
    await local.body?.cancel();
    response = new Response(null, { status: meta.status, headers: responseHeaders });
  } else {
    response = new Response(local.body, { status: meta.status, headers: responseHeaders });
  }
  Object.defineProperty(response, "url", { value: meta.url ?? url.href });
  Object.defineProperty(response, "redirected", { value: meta.redirected === true });
  if (meta.wireBytes !== undefined) Object.defineProperty(response, "wireBytes", { value: meta.wireBytes });
  return response;
};
