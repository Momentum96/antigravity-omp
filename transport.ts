import type { FetchImpl } from "@oh-my-pi/pi-ai";
import type * as tls from "node:tls";
import { ensureNativeBridgePort, shutdownNativeBridge } from "./native-bridge";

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
  skipHostname?: boolean;
}

interface BridgeResponseMeta {
  status: number;
  headers?: Array<[string, string]>;
  url?: string;
  redirected?: boolean;
  error?: BridgeErrorMeta;
}

interface BridgePreflightResult {
  ok?: boolean;
  peer?: {
    raw: string;
    subject: string;
    issuer: string;
    subjectAltName: string;
    validFrom: string;
    validTo: string;
    serialNumber: string;
    fingerprint: string;
    fingerprint256: string;
  };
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

function peerCertificate(peer: NonNullable<BridgePreflightResult["peer"]>): tls.PeerCertificate {
  return {
    raw: Buffer.from(peer.raw, "base64"),
    subject: { CN: peer.subject },
    issuer: { CN: peer.issuer },
    subjectaltname: peer.subjectAltName,
    valid_from: peer.validFrom,
    valid_to: peer.validTo,
    serialNumber: peer.serialNumber,
    fingerprint: peer.fingerprint,
    fingerprint256: peer.fingerprint256,
  } as tls.PeerCertificate;
}

async function postBridge(
  port: number,
  path: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await bridgeFetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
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
  shutdownNativeBridge();
}

/** Native Go HTTP/1.1 transport; OMP-level input validation and result wrapping only. */
export const antigravityFetch: FetchImpl = async (input, init) => {
  if (input instanceof Request)
    throw new TypeError("Antigravity transport requires a string or URL.");
  const url = new URL(input);
  const options: BunFetchRequestInit = {
    ...init,
    signal: init?.signal
      ? AbortSignal.any([init.signal, transportLifetime.signal])
      : transportLifetime.signal,
  };
  const signal = options.signal ?? transportLifetime.signal;
  const http2 = (init as BridgeFetchInit | undefined)?.http2 === true;
  const method = options.method ?? "GET";
  if (
    (method !== "POST" || typeof options.body !== "string") &&
    (method !== "GET" || options.body !== undefined)
  ) {
    throw new TypeError("Antigravity transport requires a string POST body or a bodyless GET.");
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
  const bodyBase64 = typeof options.body === "string"
    ? Buffer.from(options.body, "utf8").toString("base64")
    : undefined;
  signal.throwIfAborted();

  const ca = await pemList(options.tls?.ca);
  const cert = await pemList(options.tls?.cert);
  const key = await pemList(options.tls?.key);
  const serverName = options.tls?.serverName ?? options.tls?.servername;
  const checkServerIdentity = options.tls?.checkServerIdentity;
  const tlsSpec: BridgeTlsSpec = {
    ...(ca ? { ca } : {}),
    ...(cert ? { cert: cert.join("\n") } : {}),
    ...(key ? { key: key.join("\n") } : {}),
    ...(options.tls?.passphrase !== undefined ? { passphrase: options.tls.passphrase } : {}),
    ...(options.tls?.rejectUnauthorized !== undefined
      ? { rejectUnauthorized: options.tls.rejectUnauthorized }
      : {}),
    ...(serverName ? { serverName } : {}),
    ...(checkServerIdentity ? { skipHostname: true } : {}),
  };
  const proxyEnv = proxyEnvSnapshot();
  const proxyInsecure = process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0";
  const port = await ensureNativeBridgePort();
  signal.throwIfAborted();
  if (!port) throw new Error("Antigravity Go transport is unavailable.");

  if (checkServerIdentity) {
    const preflight = await postBridge(
      port,
      "/preflight",
      {
        url: url.href,
        proxyMode,
        ...(proxyMode === "url" ? { proxyUrl } : {}),
        proxyEnv,
        tls: tlsSpec,
        proxyInsecure,
        ...(http2 ? { http2: true } : {}),
      },
      signal,
    ).then((response) => response.json() as Promise<BridgePreflightResult>);
    if (!preflight.ok) throw makeBridgeError(preflight.error);
    const hostname = serverName ?? url.hostname.replace(/^\[|\]$/g, "");
    if (preflight.peer) {
      const result = checkServerIdentity(hostname, peerCertificate(preflight.peer));
      if (result instanceof Error) throw result;
    }
  }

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
      gzipMinimum: process.env.AGY_GZIP_REQUEST_MIN_BYTES ?? "",
      tcpDialTimeoutMs: process.env.AGY_TCP_DIAL_TIMEOUT_MS ?? "",
      tlsHandshakeTimeoutMs: process.env.AGY_TLS_HANDSHAKE_TIMEOUT_MS ?? "",
    },
    signal,
  );
  const encoded = local.headers.get("x-agy-meta");
  if (!encoded) {
    await local.body?.cancel();
    throw new Error("Antigravity Go bridge returned no response metadata.");
  }
  let meta: BridgeResponseMeta;
  try {
    meta = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as BridgeResponseMeta;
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
  return response;
};
