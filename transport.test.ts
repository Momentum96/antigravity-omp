import { afterEach, expect, test } from "bun:test";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import * as http from "node:http";
import * as http2 from "node:http2";
import * as net from "node:net";
import * as tls from "node:tls";
import { setImmediate } from "node:timers/promises";
import { createGzip, gunzipSync, gzipSync } from "node:zlib";
import { clearNativeRequestConfig, setNativeGzipMinimum } from "./native-config-store";
import { antigravityFetch, closeAntigravityTransport } from "./transport";
import { cert, endpoint, key, listen, post, proxyCert, proxyKey, targetCert, targetKey } from "./transport-fixture";

const originalGzipMinimum = process.env.AGY_GZIP_REQUEST_MIN_BYTES;
const configuredAccount = "Bearer configured-account";
const generationPath = "/v1internal:streamGenerateContent";

afterEach(() => {
  closeAntigravityTransport();
  clearNativeRequestConfig();
  if (originalGzipMinimum === undefined) delete process.env.AGY_GZIP_REQUEST_MIN_BYTES;
  else process.env.AGY_GZIP_REQUEST_MIN_BYTES = originalGzipMinimum;
});

test.each(["", "/ccpa"])("reports the exact gzip wireBytes for generation bodies (prefix=%s)", async (prefix) => {
  process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1024";
  const body = JSON.stringify({ text: "요청 본문 ".repeat(1_000) });
  const observed = Promise.withResolvers<{ headers: http.IncomingHttpHeaders; body: Buffer }>();
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      observed.resolve({ headers: request.headers, body: Buffer.concat(chunks) });
      response.end("ok");
    });
  });
  const response = await antigravityFetch(new URL(`${prefix}/v1internal:streamGenerateContent`, target.url), post({ body }));
  expect(await response.text()).toBe("ok");
  const received = await observed.promise;
  expect(received.headers["content-encoding"]).toBe("gzip");
  expect(received.headers["content-length"]).toBe(String(received.body.length));
  expect(response).toHaveProperty("wireBytes", received.body.length);
  expect(received.headers["transfer-encoding"]).toBeUndefined();
  expect(gunzipSync(received.body).toString()).toBe(body);
});

test.each([
  { path: generationPath, size: 2048, authorization: configuredAccount, compressed: true },
  { path: generationPath, size: 2047, authorization: configuredAccount },
  { path: generationPath, size: 2048, authorization: "Bearer other-account" },
  { path: generationPath, size: 2048 },
  { path: generationPath, size: 2048, authorization: configuredAccount, minimum: "", compressed: true },
  { path: generationPath, size: 2048, authorization: configuredAccount, minimum: "0" },
  { path: generationPath, size: 2048, authorization: configuredAccount, minimum: "-1" },
  { path: generationPath, size: 2048, authorization: configuredAccount, minimum: "invalid" },
  { path: generationPath, size: 2048, authorization: configuredAccount, minimum: "4096" },
  { path: generationPath, size: 2, minimum: "1" },
  { path: "/v1internal:loadCodeAssist", size: 2048, minimum: "1" },
  { path: "/oauth/token", size: 2048, minimum: "1" },
])("applies account gzip limits and environment overrides: %j", async ({ minimum, size, path, authorization, compressed }) => {
  setNativeGzipMinimum(configuredAccount, 2048);
  if (minimum === undefined) delete process.env.AGY_GZIP_REQUEST_MIN_BYTES;
  else process.env.AGY_GZIP_REQUEST_MIN_BYTES = minimum;
  const body = "x".repeat(size);
  const observed = Promise.withResolvers<{ headers: http.IncomingHttpHeaders; body: Buffer }>();
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      observed.resolve({ headers: request.headers, body: Buffer.concat(chunks) });
      response.end("ok");
    });
  });
  const headers = new Headers();
  if (authorization) headers.set("Authorization", authorization);
  const response = await antigravityFetch(new URL(path, target.url), post({ body, headers }));
  expect(await response.text()).toBe("ok");
  const received = await observed.promise;
  expect(received.headers["content-encoding"]).toBe(compressed ? "gzip" : undefined);
  expect((compressed ? gunzipSync(received.body) : received.body).toString()).toBe(body);
});

test("retries a gzip rejection once uncompressed and remembers it until transport shutdown", async () => {
  process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1";
  const body = "generation 요청 ".repeat(1_000);
  const received: { encoding: string | undefined; body: string }[] = [];
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const bytes = Buffer.concat(chunks);
      received.push({
        encoding: request.headers["content-encoding"],
        body: (request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes).toString(),
      });
      response.writeHead(received.length === 1 ? 415 : 200);
      response.end("ok");
    });
  });
  for (let count = 0; count < 2; count++) {
    const response = await antigravityFetch(target.url, post({ body }));
    expect(response.status).toBe(200);
    expect(response.url).toBe(target.url);
    expect(response.redirected).toBe(false);
    expect(response).toHaveProperty("wireBytes", Buffer.byteLength(body));
    expect(await response.text()).toBe("ok");
  }
  expect(received).toEqual([
    { encoding: "gzip", body },
    { encoding: undefined, body },
    { encoding: undefined, body },
  ]);
  closeAntigravityTransport();
  expect(await (await antigravityFetch(target.url, post({ body }))).text()).toBe("ok");
  expect(received.at(-1)).toEqual({ encoding: "gzip", body });
});

test("retries a gzip rejection with unread 415 headers without waiting for the body to end", async () => {
  process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1";
  const body = "generation ".repeat(1_000);
  const received: Array<string | undefined> = [];
  const target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push(request.headers["content-encoding"]);
      if (received.length === 1) {
        response.writeHead(415);
        response.flushHeaders();
        return;
      }
      expect(Buffer.concat(chunks).toString()).toBe(body);
      response.end("ok");
    });
  });
  try {
    const response = await antigravityFetch(target.url, post({
      body,
      signal: AbortSignal.timeout(3_000),
    }));
    expect(await response.text()).toBe("ok");
    expect(received).toEqual(["gzip", undefined]);
  } finally {
    await target[Symbol.asyncDispose]();
  }
}, 5_000);

test("preserves an explicit content encoding without compressing the body again", async () => {
  process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1";
  const body = "generation ".repeat(1_000);
  const observed = Promise.withResolvers<{ encoding: string | undefined; body: string }>();
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      observed.resolve({
        encoding: request.headers["content-encoding"],
        body: Buffer.concat(chunks).toString(),
      });
      response.end("ok");
    });
  });
  expect(await (await antigravityFetch(
    target.url,
    post({ body, headers: { "Content-Encoding": "identity" } }),
  )).text()).toBe("ok");
  expect(await observed.promise).toEqual({ encoding: "identity", body });
});

test.each([403, 307, 308].flatMap((status) => ["", "/ccpa"].map((prefix) => ({ status, prefix }))))(
  "does not replay $prefix generation after HTTP $status", async ({ status, prefix }) => {
  process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1";
  let attempts = 0;
  await using target = await endpoint((request, response) => {
    attempts++;
    request.resume();
    response.writeHead(status, { Location: "/redirected" });
    response.end("denied");
  });
  const response = await antigravityFetch(
    new URL(`${prefix}/v1internal:streamGenerateContent`, target.url),
    post({ body: "generation ".repeat(1_000) }),
  );
  expect(response.status).toBe(status);
  expect(await response.text()).toBe("denied");
  expect(attempts).toBe(1);
});

test.each([301, 302, 303])("does not carry generated gzip state into a bodyless HTTP %i redirect", async (status) => {
  process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1";
  const received: { method: string | undefined; encoding: string | undefined; length: string | undefined; size: number }[] = [];
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({
        method: request.method,
        encoding: request.headers["content-encoding"],
        length: request.headers["content-length"],
        size: Buffer.concat(chunks).length,
      });
      response.writeHead(received.length === 1 ? status : 415, { Location: "/redirected" });
      response.end("denied");
    });
  });
  const response = await antigravityFetch(target.url, post({ body: "generation ".repeat(1_000) }));
  expect(response.status).toBe(415);
  expect(response.redirected).toBe(true);
  expect(response.url).toBe(new URL("/redirected", target.url).href);
  expect(await response.text()).toBe("denied");
  expect(received).toHaveLength(2);
  expect(received[0]).toMatchObject({ method: "POST", encoding: "gzip" });
  expect(received[1]).toEqual({ method: "GET", encoding: undefined, length: undefined, size: 0 });
});

test("shutdown cancels pending compression without dispatching and permits a fresh transport lifetime", async () => {
  process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1";
  let requests = 0;
  await using target = await endpoint((request, response) => {
    requests++;
    request.resume();
    response.end("ok");
  });
  const pending = antigravityFetch(target.url, post({ body: "generation ".repeat(1_000) }));
  closeAntigravityTransport();
  expect(await pending.catch((error: unknown) => error)).toMatchObject({ name: "AbortError" });
  expect(requests).toBe(0);
  expect(await (await antigravityFetch(target.url, post())).text()).toBe("ok");
  expect(requests).toBe(1);
});

test.each(["record", "Headers"])(
  "omits compatibility headers at the HTTPS boundary with %s headers",
  async (kind) => {
    const observed = Promise.withResolvers<http.IncomingHttpHeaders>();
    await using target = await endpoint((request, response) => {
      observed.resolve(request.headers);
      response.end("ok");
    });
    const values = {
      Accept: "*/*",
      "Anthropic-Beta": "must-not-leak",
      "X-Ccpa-Test": "retained",
      "User-Agent":
        "antigravity/hub/9.9.9 (aidev_client; os_type=darwin; arch=arm64; cl=1234567890)",
    };
    const response = await antigravityFetch(
      target.url,
      post({ headers: kind === "Headers" ? new Headers(values) : values }),
    );
    await response.text();
    const headers = await observed.promise;
    expect(headers.accept).toBeUndefined();
    expect(headers["anthropic-beta"]).toBeUndefined();
    expect(headers.connection).toBeUndefined();
    expect(headers["x-ccpa-test"]).toBe("retained");
    expect(headers["user-agent"]).toBe(
      "antigravity/cli/9.9.9 (aidev_client; os_type=darwin; arch=arm64; cl=1234567890; auth_method=consumer)",
    );
    expect(headers["content-length"]).toBeUndefined();
    expect(headers["transfer-encoding"]).toBe("chunked");
    expect(response.url).toBe(target.url);
  },
);

test("omits compatibility headers for plain HTTP loopback", async () => {
  const observed = Promise.withResolvers<http.IncomingHttpHeaders>();
  const server = http.createServer((request, response) => {
    observed.resolve(request.headers);
    response.end("ok");
  });
  const port = await listen(server);
  try {
    const response = await antigravityFetch(
      `http://127.0.0.1:${port}`,
      post({ headers: { Accept: "*/*", "anthropic-beta": "removed" } }),
    );
    expect(await response.text()).toBe("ok");
    const headers = await observed.promise;
    expect(headers.accept).toBeUndefined();
    expect(headers["anthropic-beta"]).toBeUndefined();
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

test.each([false, true])("delivers SSE before completion with gzip=%s", async (gzip) => {
  const finish = Promise.withResolvers<void>();
  await using target = await endpoint((_request, stream) => {
    stream.writeHead(200, {
      "content-type": "text/event-stream",
      ...(gzip ? { "content-encoding": "gzip" } : {}),
    });
    if (gzip) {
      const encoder = createGzip();
      encoder.on("error", (error) => stream.destroy(error));
      encoder.pipe(stream);
      encoder.write("data: first\n\n");
      encoder.flush();
      void finish.promise.then(() => encoder.end("data: last\n\n"));
    } else {
      stream.write("data: first\n\n");
      void finish.promise.then(() => stream.end("data: last\n\n"));
    }
  });
  const response = await antigravityFetch(target.url, post());
  const reader = response.body?.getReader();
  if (!reader) throw new TypeError("Missing SSE body.");
  try {
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
    finish.resolve();
    let remainder = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      remainder += new TextDecoder().decode(next.value);
    }
    expect(remainder).toBe("data: last\n\n");
  } finally {
    finish.resolve();
    reader.releaseLock();
  }
});

test("rejects pre-aborted requests before sending an HTTP request", async () => {
  let connections = 0;
  await using target = await endpoint((_request, stream) => {
    connections++;
    stream.end();
  });
  const controller = new AbortController();
  controller.abort(new DOMException("cancelled", "AbortError"));
  const error = await antigravityFetch(target.url, post({ signal: controller.signal })).catch(
    (reason: unknown) => reason,
  );
  expect(error).toMatchObject({ name: "AbortError", message: "cancelled" });
  expect(connections).toBe(0);
});

test("rejects an untrusted TLS endpoint instead of disabling certificate verification", async () => {
  await using target = await endpoint((_request, stream) => {
    stream.end("ok");
  });
  const error = await antigravityFetch(target.url, post({ tls: {} })).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
});

test.each([
  { method: "GET", body: "{}" },
  { method: "GET", body: new Uint8Array([1]) },
  { method: "POST", body: new Uint16Array([1]) },
  { method: "POST", body: "{}", proxy: "socks5://localhost:9999" },
])("rejects unsupported request inputs: %j", async (options) => {
  let requests = 0;
  await using target = await endpoint((_request, response) => {
    requests++;
    response.end();
  });
  const error = await antigravityFetch(target.url, post(options)).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(TypeError);
  expect(requests).toBe(0);
});

test.each(["headers", "body", "cancel"])(
  "closes the HTTP/1.1 connection on %s cancellation",
  async (phase) => {
    const arrived = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    await using target = await endpoint((_request, stream) => {
      stream.once("close", () => closed.resolve());
      if (phase !== "headers") {
        stream.write("data: ready\n\n");
      }
      arrived.resolve();
    });
    const controller = new AbortController();
    const pending = antigravityFetch(target.url, post({ signal: controller.signal }));
    await arrived.promise;
    if (phase === "headers") {
      controller.abort(new DOMException("cancelled", "AbortError"));
      const error = await pending.catch((reason: unknown) => reason);
      expect(error).toMatchObject({ name: "AbortError", message: "cancelled" });
    } else {
      const response = await pending;
      const reader = response.body?.getReader();
      if (!reader) throw new TypeError("Missing response body.");
      await reader.read();
      if (phase === "cancel") await reader.cancel();
      else {
        controller.abort(new DOMException("cancelled", "AbortError"));
        const error = await reader.read().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(Error);
      }
    }
    await closed.promise;
  },
);

async function proxyServer(
  secure: boolean,
  targetPort: number,
  stalled = false,
  credentials: { key: string; cert: string } = { key, cert },
) {
  const observed = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<void>();
  const requests: string[] = [];
  const sockets = new Set<net.Socket>();
  const accept = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      closed.resolve();
    });
    socket.on("error", () => {
      /* Peer cancellation closes fixture tunnels. */
    });
    let request = "";
    const receive = (chunk: Buffer): void => {
      request += chunk.toString();
      if (!request.includes("\r\n\r\n")) return;
      socket.off("data", receive);
      requests.push(request);
      observed.resolve(request);
      if (stalled) return;
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        socket.pipe(upstream).pipe(socket);
      });
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.on("error", (error) => socket.destroy(error));
      socket.once("close", () => upstream.destroy());
    };
    socket.on("data", receive);
  };
  const server = secure ? tls.createServer(credentials, accept) : net.createServer(accept);
  const port = await listen(server);
  return {
    url: `${secure ? "https" : "http"}://user:secret@127.0.0.1:${port}`,
    observed: observed.promise,
    closed: closed.promise,
    requests,
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) socket.destroy();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}

test.each([false, true])(
  "routes through an authenticated CONNECT proxy with TLS=%s",
  async (secure) => {
    const ports = new Set<number | undefined>();
    await using target = await endpoint((request, stream) => {
      ports.add(request.socket.remotePort);
      const headers = request.headers;
      stream.end(
        JSON.stringify({
          accept: headers.accept ?? null, beta: headers["anthropic-beta"] ?? null,
          connection: headers.connection ?? null,
        }),
      );
    });
    await using proxy = await proxyServer(secure, Number(new URL(target.url).port));
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    // The fixture proxy has an ephemeral self-signed certificate. Target CA trust is tested separately.
    if (secure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      for (let count = 0; count < 2; count++) {
        const response = await antigravityFetch(
          target.url,
          post({ proxy: proxy.url, headers: { Accept: "*/*", "anthropic-beta": "removed" } }),
        );
        expect(await response.json()).toEqual({ accept: null, beta: null, connection: null });
      }
      expect(await proxy.observed).toContain("Proxy-Authorization: Basic dXNlcjpzZWNyZXQ=");
      expect(await proxy.observed).toContain("User-Agent: Go-http-client/1.1");
      expect(proxy.requests).toHaveLength(1);
      expect(ports.size).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
    }
  },
);

test("validates an HTTPS proxy with its own hostname and CA, and the target with serverName", async () => {
  let targetRequests = 0;
  await using target = await endpoint((request, response) => {
    targetRequests++;
    request.resume();
    response.end("ok");
  }, { key: targetKey, cert: targetCert });
  const targetPort = Number(new URL(target.url).port);
  await using proxy = await proxyServer(true, targetPort, false, { key: proxyKey, cert: proxyCert });
  const proxyUrl = `https://127.0.0.1:${new URL(proxy.url).port}`;
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    const response = await antigravityFetch(target.url, post({
      proxy: proxyUrl,
      tls: { ca: [targetCert, proxyCert], serverName: "localhost" },
    }));
    expect(await response.text()).toBe("ok");
    expect(targetRequests).toBe(1);
    expect(await proxy.observed).toContain(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1`);

    const untrustedProxy = await antigravityFetch(target.url, post({
      proxy: proxyUrl,
      tls: { ca: targetCert, serverName: "localhost" },
    })).catch((error: unknown) => error);
    expect(untrustedProxy).toBeInstanceOf(Error);

    const untrustedTarget = await antigravityFetch(target.url, post({
      proxy: proxyUrl,
      tls: { ca: proxyCert, serverName: "localhost" },
    })).catch((error: unknown) => error);
    expect(untrustedTarget).toBeInstanceOf(Error);

    const wrongServerName = await antigravityFetch(target.url, post({
      proxy: proxyUrl,
      tls: { ca: [targetCert, proxyCert], serverName: "127.0.0.1" },
    })).catch((error: unknown) => error);
    expect(wrongServerName).toBeInstanceOf(Error);
    expect(targetRequests).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
});

test("honors provider proxy environment and explicit direct override", async () => {
  await using target = await endpoint((_request, stream) => {
    stream.end("ok");
  });
  await using proxy = await proxyServer(false, Number(new URL(target.url).port));
  const previous = process.env.PI_PROXY_GOOGLE_ANTIGRAVITY;
  process.env.PI_PROXY_GOOGLE_ANTIGRAVITY = proxy.url;
  __resetProxyCache();
  try {
    const remote = new URL(target.url);
    remote.hostname = "ccpa.invalid";
    const options = post({ tls: { ca: cert, serverName: "localhost" } });
    delete options.proxy;
    const response = await antigravityFetch(remote, options);
    expect(await response.text()).toBe("ok");
    expect(await proxy.observed).toContain(`CONNECT ccpa.invalid:${remote.port} HTTP/1.1`);
    const direct = await antigravityFetch(target.url, post());
    expect(await direct.text()).toBe("ok");
  } finally {
    if (previous === undefined) delete process.env.PI_PROXY_GOOGLE_ANTIGRAVITY;
    else process.env.PI_PROXY_GOOGLE_ANTIGRAVITY = previous;
    __resetProxyCache();
  }
});

test.each(["userinfo", "Uint8Array", "ArrayBuffer"] as const)(
  "preserves HTTP/1.1 userinfo and HTTP/2 binary log framing (%s)",
  async (kind) => {
    const sockets = new Set<net.Socket>();
    const server = http2.createSecureServer({ key, cert, allowHTTP1: true });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.on("request", (request, response) => {
      const chunks: Buffer[] = [];
      const alpn = (request.socket as tls.TLSSocket).alpnProtocol;
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        response.end(JSON.stringify({
          version: request.httpVersion,
          alpn,
          userAgent: request.headers["user-agent"],
          bytes: Array.from(Buffer.concat(chunks)),
        }));
      });
    });
    const port = await listen(server);
    try {
      const userinfo = kind === "userinfo";
      const path = userinfo ? "/oauth2/v2/userinfo" : "/log";
      const view = new Uint8Array([42, 0, 128, 255, 42]).subarray(1, 4);
      const options: BunFetchRequestInit & { http2?: boolean } = userinfo
        ? { method: "GET", proxy: false, tls: { ca: cert, serverName: "localhost" } }
        : {
            ...post({
              body: kind === "Uint8Array" ? view : view.slice().buffer,
              headers: { "Content-Type": "application/octet-stream", "User-Agent": "Go-http-client/2.0" },
            }),
            http2: true,
          };
      const response = await antigravityFetch(`https://127.0.0.1:${port}${path}`, options);
      expect(await response.json()).toEqual(userinfo
        ? { version: "1.1", alpn: "http/1.1", userAgent: "Go-http-client/1.1", bytes: [] }
        : { version: "2.0", alpn: "h2", userAgent: "Go-http-client/2.0", bytes: [0, 128, 255] });
    } finally {
      for (const socket of sockets) socket.destroy();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  },
);

test("negotiates h2 and reports the Go HTTP/2 effective SETTINGS values", async () => {
  const sockets = new Set<net.Socket>();
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let settings: unknown;
  server.on("session", (session) => {
    session.on("remoteSettings", (value) => {
      settings = value;
    });
  });
  server.on("request", (request, response) => {
    response.end(JSON.stringify({ alpn: (request.socket as tls.TLSSocket).alpnProtocol, settings }));
  });
  const port = await listen(server);
  try {
    const options = { ...post(), http2: true } as BunFetchRequestInit & { http2?: boolean };
    const response = await antigravityFetch(`https://127.0.0.1:${port}/log`, options);
    expect(await response.json()).toEqual({
      alpn: "h2",
      settings: {
        headerTableSize: 4096,
        enablePush: false,
        maxConcurrentStreams: 4294967295,
        initialWindowSize: 4194304,
        maxFrameSize: 1048576,
        maxHeaderListSize: 10485760,
        maxHeaderSize: 10485760,
        enableConnectProtocol: false,
      },
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});


test("emits Accept-Encoding in Go's automatic header order after caller headers", async () => {
  const sockets = new Set<net.Socket>();
  const observed = Promise.withResolvers<string>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let raw = "";
    const onData = (chunk: Buffer) => {
      raw += chunk.toString("latin1");
      if (!raw.includes("\r\n\r\n")) return;
      socket.removeListener("data", onData);
      observed.resolve(raw);
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    };
    socket.on("data", onData);
  });
  const port = await listen(server);
  try {
    const response = await antigravityFetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, post({
      body: "{}",
      headers: { Authorization: "Bearer header-order", "User-Agent": "antigravity/cli/1.5.32" },
    }));
    expect(await response.text()).toBe("ok");
    const raw = await observed.promise;
    const lines = raw.slice(0, raw.indexOf("\r\n\r\n")).split("\r\n").slice(1);
    const names = lines.map((line) => line.slice(0, line.indexOf(":")).toLowerCase());
    expect(names.indexOf("authorization")).toBeGreaterThan(-1);
    expect(names.indexOf("accept-encoding")).toBeGreaterThan(names.indexOf("authorization"));
    expect(names.filter((name) => name === "accept-encoding")).toHaveLength(1);
    expect(raw).toContain("Accept-Encoding: gzip\r\n");
  } finally {
    for (const socket of sockets) socket.destroy();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

test("emits raw HTTP/2 preface, SETTINGS, WINDOW_UPDATE, HEADERS and DATA frames", async () => {
  const preface = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
  const sockets = new Set<net.Socket>();
  const captured = Promise.withResolvers<Buffer>();
  function completeFrames(buffer: Buffer) {
    const frames: { type: number; flags: number; stream: number; payload: Buffer }[] = [];
    let offset = preface.length;
    while (offset + 9 <= buffer.length) {
      const length = buffer.readUIntBE(offset, 3);
      if (offset + 9 + length > buffer.length) break;
      frames.push({
        type: buffer[offset + 3] ?? 0,
        flags: buffer[offset + 4] ?? 0,
        stream: buffer.readUInt32BE(offset + 5) & 0x7fffffff,
        payload: buffer.subarray(offset + 9, offset + 9 + length),
      });
      offset += 9 + length;
    }
    return frames;
  }
  const server = tls.createServer({ key, cert, ALPNProtocols: ["h2"] }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < preface.length) return;
      if (completeFrames(buffer).some((frame) => frame.type === 0 && frame.stream === 1)) captured.resolve(buffer);
    });
  });
  const port = await listen(server);
  const controller = new AbortController();
  try {
    const options: BunFetchRequestInit & { http2?: boolean } = {
      ...post({ body: new Uint8Array([1, 2, 3]), headers: { "Content-Type": "application/octet-stream" } }),
      http2: true,
      signal: controller.signal,
    };
    const pending = antigravityFetch(`https://127.0.0.1:${port}/log`, options);
    const buffer = await Promise.race([
      captured.promise,
      pending.then(() => {
        throw new Error("HTTP/2 request ended before frames were captured");
      }),
    ]);
    controller.abort();
    const error = await pending.catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: "AbortError" });
    expect(buffer.subarray(0, preface.length)).toEqual(preface);
    const frames = completeFrames(buffer);
    expect(frames.map(({ type, stream, flags }) => [type, stream, flags])).toEqual([
      [4, 0, 0], // SETTINGS
      [8, 0, 0], // WINDOW_UPDATE
      [1, 1, 4], // HEADERS, END_HEADERS
      [0, 1, 1], // DATA, END_STREAM
    ]);
    const settings = frames[0]?.payload;
    if (!settings) throw new Error("Missing SETTINGS frame payload");
    expect(settings.length).toBe(4 * 6);
    const values: [number, number][] = [];
    for (let offset = 0; offset < settings.length; offset += 6) {
      const id = settings.readUInt16BE(offset);
      const value = settings.readUInt32BE(offset + 2);
      values.push([id, value]);
    }
    expect(values).toEqual([[2, 0], [4, 4194304], [5, 1048576], [6, 10485760]]);
    expect(frames[1]?.payload).toEqual(Buffer.from([0x40, 0x00, 0x00, 0x00]));
    expect(frames[3]?.payload).toEqual(Buffer.from([1, 2, 3]));
  } finally {
    controller.abort();
    for (const socket of sockets) socket.destroy();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

test.each([false, true].flatMap((streaming) => ["", "/ccpa"].map((prefix) => ({ streaming, prefix }))))(
  "preserves UTF-8 bytes with $prefix stream request framing=$streaming", async ({ streaming, prefix }) => {
  const body = "한국어 😀\u0000 finish";
  const observed = Promise.withResolvers<{
    headers: http.IncomingHttpHeaders; rawHeaders: string[]; body: Buffer;
  }>();
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      observed.resolve({ headers: request.headers, rawHeaders: request.rawHeaders, body: Buffer.concat(chunks) });
      response.end("ok");
    });
  });
  const url = new URL(target.url);
  url.pathname = `${prefix}/v1internal:${streaming ? "streamGenerateContent" : "loadCodeAssist"}`;
  const response = await antigravityFetch(url, post({ body }));
  expect(await response.text()).toBe("ok");
  const received = await observed.promise;
  expect(received.body).toEqual(Buffer.from(body));
  expect(response).toHaveProperty("wireBytes", received.body.length);
  expect(received.headers["content-length"]).toBe(streaming ? undefined : String(Buffer.byteLength(body)));
  expect(received.headers["transfer-encoding"]).toBe(streaming ? "chunked" : undefined);
  expect(received.rawHeaders.filter((_value, index) => index % 2 === 0).slice(0, 3))
    .toEqual(["Host", "User-Agent", streaming ? "Transfer-Encoding" : "Content-Length"]);
});

test("GET uses the Go HTTP/1.1 fallback UA and no body framing", async () => {
  const observed = Promise.withResolvers<http.IncomingHttpHeaders>();
  await using target = await endpoint((request, response) => {
    observed.resolve(request.headers);
    response.end("ok");
  });
  const options: BunFetchRequestInit = {
    method: "GET", proxy: false, tls: { ca: cert, serverName: "localhost" },
    headers: { "Content-Length": "123", "Transfer-Encoding": "chunked", "X-Custom": "retained" },
  };
  const response = await antigravityFetch(target.url, options);
  await response.text();
  expect(response).not.toHaveProperty("wireBytes");
  const headers = await observed.promise;
  expect(headers["user-agent"]).toBe("Go-http-client/1.1");
  expect(headers["content-length"]).toBeUndefined();
  expect(headers["transfer-encoding"]).toBeUndefined();
  expect(headers["x-custom"]).toBe("retained");
});

test("reuses eligible HTTPS connections and explicitly shuts down the pool", async () => {
  const ports: Array<number | undefined> = [];
  const connectionHeaders: Array<string | undefined> = [];
  await using target = await endpoint((request, response) => {
    ports.push(request.socket.remotePort);
    connectionHeaders.push(request.headers.connection);
    request.resume();
    response.end("ok");
  });
  for (let count = 0; count < 2; count++) {
    const response = await antigravityFetch(target.url, post());
    await response.text();
  }
  expect(ports[1]).toBe(ports[0]);
  closeAntigravityTransport();
  const response = await antigravityFetch(target.url, post());
  await response.text();
  expect(ports[2]).not.toBe(ports[0]);
  expect(connectionHeaders).toEqual([undefined, undefined, undefined]);
});

test("reuses plain HTTP loopback connections", async () => {
  const ports = new Set<number | undefined>();
  const server = http.createServer((request, response) => {
    ports.add(request.socket.remotePort);
    request.resume();
    response.end("ok");
  });
  const port = await listen(server);
  try {
    const options: BunFetchRequestInit = { proxy: false };
    for (let count = 0; count < 2; count++) {
      const response = await antigravityFetch(`http://127.0.0.1:${port}`, options);
      await response.text();
    }
    expect(ports.size).toBe(1);
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

test("does not reuse sockets across proxy identities or direct traffic", async () => {
  const ports: Array<number | undefined> = [];
  await using target = await endpoint((request, response) => {
    ports.push(request.socket.remotePort);
    request.resume();
    response.end("ok");
  });
  await using first = await proxyServer(false, Number(new URL(target.url).port));
  await using second = await proxyServer(false, Number(new URL(target.url).port));
  const otherCredentials = new URL(first.url);
  otherCredentials.username = "other";
  otherCredentials.password = "password";
  for (const proxy of [first.url, second.url, false, first.url, second.url, otherCredentials.href, first.url] as const) {
    const response = await antigravityFetch(target.url, post({ proxy }));
    await response.text();
  }
  expect(new Set(ports.slice(0, 3)).size).toBe(3);
  expect(ports[3]).toBe(ports[0]);
  expect(ports[4]).toBe(ports[1]);
  expect(ports[5]).not.toBe(ports[0]);
  expect(ports[6]).toBe(ports[0]);
  expect(first.requests).toHaveLength(2);
  expect(first.requests[1]).toContain("Proxy-Authorization: Basic b3RoZXI6cGFzc3dvcmQ=");
  expect(second.requests).toHaveLength(1);
});

test.each([false, true])("isolates TLS verification and identity callbacks with proxy=%s", async (proxied) => {
  await using target = await endpoint((request, response) => {
    request.resume();
    response.end("ok");
  });
  await using proxy = await proxyServer(false, Number(new URL(target.url).port));
  const route = proxied ? proxy.url : false;
  const trusted = await antigravityFetch(target.url, post({ proxy: route }));
  await trusted.text();
  const untrusted = await antigravityFetch(target.url, post({ proxy: route, tls: {} }))
    .catch((error: unknown) => error);
  expect(untrusted).toBeInstanceOf(Error);
  const wrongName = await antigravityFetch(target.url, post({
    proxy: route, tls: { ca: cert, serverName: "not-localhost.invalid" },
  })).catch((error: unknown) => error);
  expect(wrongName).toBeInstanceOf(Error);
  const denied = await antigravityFetch(target.url, post({
    proxy: route,
    tls: { ca: cert, serverName: "localhost", checkServerIdentity: () => new Error("identity denied") },
  })).catch((error: unknown) => error);
  expect(denied).toMatchObject({ message: "identity denied" });
});

test("lets a custom checkServerIdentity accept a mismatched serverName", async () => {
  await using target = await endpoint((request, response) => {
    request.resume();
    response.end("ok");
  });
  const mismatched = { ca: cert, serverName: "mismatched.invalid" };
  const defaultError = await antigravityFetch(target.url, post({ tls: mismatched }))
    .catch((error: unknown) => error);
  expect(defaultError).toBeInstanceOf(Error);
  const calls: Array<{ hostname: string; subjectCN: unknown }> = [];
  const response = await antigravityFetch(target.url, post({
    tls: {
      ...mismatched,
      checkServerIdentity: (hostname, peer) => {
        calls.push({ hostname, subjectCN: peer.subject.CN });
        return undefined;
      },
    },
  }));
  expect(await response.text()).toBe("ok");
  expect(calls).toEqual([{ hostname: "mismatched.invalid", subjectCN: "localhost" }]);
});

test("propagates a checkServerIdentity denial exactly without sending a request", async () => {
  let requests = 0;
  await using target = await endpoint((request, response) => {
    requests++;
    request.resume();
    response.end("ok");
  });
  const denial = "identity denied: custom host rejected (403)";
  const error = await antigravityFetch(target.url, post({
    tls: {
      ca: cert,
      serverName: "localhost",
      checkServerIdentity: () => new Error(denial),
    },
  })).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(denial);
  expect(requests).toBe(0);
});

async function invokeFailingIdentityCallback(targetUrl: string, mode: "return" | "throw") {
  const message = `identity metadata rejected (${mode})`;
  const code = `ERR_IDENTITY_${mode.toUpperCase()}`;
  let calls = 0;
  const checkServerIdentity = () => {
    calls += 1;
    const error = Object.assign(new TypeError(message), { code });
    if (mode === "throw") throw error;
    return error;
  };
  const error = await antigravityFetch(targetUrl, post({
    tls: { ca: cert, serverName: "localhost", checkServerIdentity },
  })).catch((reason: unknown) => reason);
  return { error, calls, message, code };
}

test.each(["return", "throw"] as const)(
  "propagates checkServerIdentity callback TypeError metadata with code when %s",
  async (mode) => {
    let requests = 0;
    await using target = await endpoint((request, response) => {
      requests += 1;
      request.resume();
      response.end("ok");
    });
    const outcome = await invokeFailingIdentityCallback(target.url, mode);
    expect(outcome.error).toBeInstanceOf(TypeError);
    expect(outcome.error).toMatchObject({ message: outcome.message, code: outcome.code });
    expect(outcome.calls).toBe(1);
    expect(requests).toBe(0);
  },
);

test.each([false, true])(
  "passes a structured peer certificate to checkServerIdentity with proxy=%s",
  async (proxied) => {
    await using target = await endpoint((request, response) => {
      request.resume();
      response.end("ok");
    });
    await using proxy = await proxyServer(false, Number(new URL(target.url).port));
    const calls: Array<{
      hostname: string;
      subjectCN: unknown;
      fingerprint512: string;
      rawIsBuffer: boolean;
      rawLength: number;
    }> = [];
    const checkServerIdentity = (hostname: string, peer: tls.PeerCertificate) => {
      calls.push({
        hostname,
        subjectCN: peer.subject.CN,
        fingerprint512: peer.fingerprint512,
        rawIsBuffer: Buffer.isBuffer(peer.raw),
        rawLength: peer.raw.length,
      });
      return undefined;
    };
    const response = await antigravityFetch(target.url, post({
      proxy: proxied ? proxy.url : false,
      tls: { ca: cert, serverName: "localhost", checkServerIdentity },
    }));
    expect(await response.text()).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.hostname).toBe("localhost");
    expect(calls[0]?.subjectCN).toBe("localhost");
    expect(calls[0]?.fingerprint512.length).toBeGreaterThan(0);
    expect(calls[0]?.rawIsBuffer).toBe(true);
    expect(calls[0]?.rawLength).toBeGreaterThan(0);
  },
);

test("runs checkServerIdentity for each redirected destination connection", async () => {
  await using destination = await endpoint((request, response) => {
    request.resume();
    response.end("redirected");
  });
  await using origin = await endpoint((request, response) => {
    request.resume();
    response.writeHead(302, { Location: destination.url });
    response.end();
  });
  const calls: Array<{
    hostname: string;
    subjectCN: unknown;
    fingerprint512: string;
    rawIsBuffer: boolean;
    rawLength: number;
  }> = [];
  const checkServerIdentity = (hostname: string, peer: tls.PeerCertificate) => {
    calls.push({
      hostname,
      subjectCN: peer.subject.CN,
      fingerprint512: peer.fingerprint512,
      rawIsBuffer: Buffer.isBuffer(peer.raw),
      rawLength: peer.raw.length,
    });
    return undefined;
  };
  const response = await antigravityFetch(origin.url, post({
    tls: { ca: cert, serverName: "localhost", checkServerIdentity },
  }));
  expect(await response.text()).toBe("redirected");
  expect(response.url).toBe(destination.url);
  expect(response.redirected).toBe(true);
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.hostname).toBe("localhost");
    expect(call.subjectCN).toBe("localhost");
    expect(call.fingerprint512.length).toBeGreaterThan(0);
    expect(call.rawIsBuffer).toBe(true);
    expect(call.rawLength).toBeGreaterThan(0);
  }
});

test("propagates a checkServerIdentity denial on redirect without sending the redirected request", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let destinationRequests = 0;
    await using destination = await endpoint((request, response) => {
      destinationRequests++;
      request.resume();
      response.end("must not be reached");
    });
    await using origin = await endpoint((request, response) => {
      request.resume();
      response.writeHead(302, { Location: destination.url });
      response.end();
    });
    let callbacks = 0;
    const error = await antigravityFetch(origin.url, post({
      tls: {
        ca: cert,
        serverName: "localhost",
        checkServerIdentity: () => {
          callbacks++;
          return callbacks === 1 ? undefined : new Error("redirect identity denied");
        },
      },
    })).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: "redirect identity denied" });
    expect(callbacks).toBe(2);
    expect(destinationRequests).toBe(0);
    await setImmediate();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("removes content-encoding and content-length after decoding a gzip response", async () => {
  const payload = "decoded response 한국어";
  const compressed = gzipSync(Buffer.from(payload));
  await using target = await endpoint((request, response) => {
    request.resume();
    response.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Encoding": "gzip",
      "Content-Length": String(compressed.length),
    });
    response.end(compressed);
  });
  const response = await antigravityFetch(target.url, post());
  expect(response.headers.get("content-encoding")).toBeNull();
  expect(response.headers.get("content-length")).toBeNull();
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe(payload);
});

test("preserves custom CA and client-certificate authentication", async () => {
  await using target = await endpoint((request, response) => {
    response.end(String((request.socket as tls.TLSSocket).authorized));
  }, { requestCert: true, rejectUnauthorized: true, ca: cert });
  const response = await antigravityFetch(target.url, post({
    tls: { ca: cert, cert, key, serverName: "localhost" },
  }));
  expect(await response.text()).toBe("true");
  const missing = await antigravityFetch(target.url, post()).catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(Error);
});

test.each(["CONNECT", "TLS"])("aborts an in-progress proxy %s handshake without orphan sockets", async (phase) => {
  const reached = Promise.withResolvers<void>();
  const upstreamSockets = new Set<net.Socket>();
  const upstream = net.createServer((socket) => {
    upstreamSockets.add(socket);
    socket.once("close", () => upstreamSockets.delete(socket));
    socket.on("error", () => {});
    reached.resolve();
  });
  const port = await listen(upstream);
  await using proxy = await proxyServer(false, port, phase === "CONNECT");
  try {
    const controller = new AbortController();
    const pending = antigravityFetch(`https://127.0.0.1:${port}`, post({
      proxy: proxy.url, signal: controller.signal,
    })).catch((error: unknown) => error);
    if (phase === "CONNECT") await proxy.observed;
    else await reached.promise;
    controller.abort(new DOMException("handshake cancelled", "AbortError"));
    expect(await pending).toMatchObject({ name: "AbortError", message: "handshake cancelled" });
    await proxy.closed;
  } finally {
    for (const socket of upstreamSockets) socket.destroy();
    const closed = Promise.withResolvers<void>();
    upstream.close(() => closed.resolve());
    await closed.promise;
  }
});

test("final shutdown aborts pending proxy connections", async () => {
  await using proxy = await proxyServer(false, 1, true);
  const pending = antigravityFetch("https://127.0.0.1:1", post({ proxy: proxy.url }))
    .catch((error: unknown) => error);
  await proxy.observed;
  closeAntigravityTransport();
  expect(await pending).toBeInstanceOf(Error);
  await proxy.closed;
});

test.each([301, 302, 303, 307, 308])("follows %s redirects with safe method and string-body replay", async (status) => {
  const seen: Array<{ method: string | undefined; body: string; authorization: string | undefined }> = [];
  await using target = await endpoint((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      seen.push({ method: request.method, body, authorization: request.headers.authorization });
      if (request.url?.startsWith("/first")) {
        response.writeHead(status, { Location: "/last" });
        response.end("redirect");
      } else response.end("done");
    });
  });
  const first = new URL("/first", target.url);
  const response = await antigravityFetch(first, post({
    body: "utf8 한글", headers: { Authorization: "Bearer retained" },
  }));
  expect(await response.text()).toBe("done");
  expect(response.url).toBe(new URL("/last", target.url).href);
  expect(response.redirected).toBe(true);
  expect(seen[1]).toEqual({
    method: status < 307 ? "GET" : "POST",
    body: status < 307 ? "" : "utf8 한글",
    authorization: "Bearer retained",
  });
});

test("strips credentials across redirect domains and HTTPS downgrades", async () => {
  const seen = Promise.withResolvers<http.IncomingHttpHeaders>();
  const server = http.createServer((request, response) => {
    seen.resolve(request.headers);
    response.end("done");
  });
  const ready = Promise.withResolvers<void>();
  server.once("error", ready.reject);
  // Listen on both loopback families so localhost DNS ordering is immaterial.
  server.listen(0, () => ready.resolve());
  await ready.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new TypeError("Missing loopback port.");
  const port = address.port;
  try {
    await using target = await endpoint((_request, response) => {
      response.writeHead(302, { Location: `http://localhost:${port}/last` });
      response.end();
    });
    const response = await antigravityFetch(target.url, post({
      headers: { Authorization: "Bearer secret", Cookie: "session=secret", Referer: "https://secret.invalid/" },
    }));
    expect(await response.text()).toBe("done");
    const headers = await seen.promise;
    expect(headers.authorization).toBeUndefined();
    expect(headers.cookie).toBeUndefined();
    expect(headers.referer).toBeUndefined();
  } finally {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

test("stops default redirect loops after ten requests", async () => {
  let requests = 0;
  await using target = await endpoint((_request, response) => {
    requests++;
    response.writeHead(302, { Location: "/again" });
    response.end();
  });
  const error = await antigravityFetch(target.url, post()).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(TypeError);
  expect(requests).toBe(10);
});

test.each([307, 308])("does not replay unknown-length generation bodies after %s", async (status) => {
  let requests = 0;
  await using target = await endpoint((_request, response) => {
    requests++;
    response.writeHead(status, { Location: "/must-not-generate-again" });
    response.end("not replayed");
  });
  const response = await antigravityFetch(target.url, post());
  expect(response.status).toBe(status);
  expect(response.redirected).toBe(false);
  expect(await response.text()).toBe("not replayed");
  expect(requests).toBe(1);
});

test.each([307, 308].flatMap((status) => ["", "/ccpa"].map((prefix) => ({ status, prefix }))))(
  "rejects $prefix generation redirects in error mode after HTTP $status",
  async ({ status, prefix }) => {
    process.env.AGY_GZIP_REQUEST_MIN_BYTES = "1";
    let requests = 0;
    await using target = await endpoint((request, response) => {
      requests++;
      request.resume();
      response.writeHead(status, { Location: "/must-not-generate-again" });
      response.end("denied");
    });
    const error = await antigravityFetch(
      new URL(`${prefix}/v1internal:streamGenerateContent`, target.url),
      post({ body: "generation ".repeat(1_000), redirect: "error" }),
    ).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toMatchObject({ message: "Antigravity redirect mode forbids redirects." });
    expect(requests).toBe(1);
  },
);

test.each(
  [307, 308].flatMap((status) =>
    ["", "/ccpa"].flatMap((prefix) =>
      [undefined, "0"].map((minimum) => ({ status, prefix, minimum })),
    ),
  ),
)(
  "rejects $prefix uncompressed generation redirects in error mode after HTTP $status (gzipMinimum=$minimum)",
  async ({ status, prefix, minimum }) => {
    if (minimum === undefined) delete process.env.AGY_GZIP_REQUEST_MIN_BYTES;
    else process.env.AGY_GZIP_REQUEST_MIN_BYTES = minimum;
    const body = "generation ".repeat(1_000);
    let requests = 0;
    const observed: Array<{ encoding: string | undefined; body: string }> = [];
    await using target = await endpoint((request, response) => {
      requests += 1;
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        observed.push({
          encoding: request.headers["content-encoding"],
          body: Buffer.concat(chunks).toString(),
        });
        response.writeHead(status, { Location: "/must-not-generate-again" });
        response.end("denied");
      });
    });
    const error = await antigravityFetch(
      new URL(`${prefix}/v1internal:streamGenerateContent`, target.url),
      post({ body, redirect: "error" }),
    ).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toMatchObject({ message: "Antigravity redirect mode forbids redirects." });
    expect(observed).toEqual([{ encoding: undefined, body }]);
    expect(requests).toBe(1);
  },
);

test("keeps explicit caller user-agent and encoding headers", async () => {
  const observed = Promise.withResolvers<http.IncomingHttpHeaders>();
  await using target = await endpoint((request, response) => {
    observed.resolve(request.headers);
    response.end("ok");
  });
  const response = await antigravityFetch(target.url, post({
    headers: { "User-Agent": "caller-agent", "Accept-Encoding": "identity", "X-Other": "unchanged" },
  }));
  await response.text();
  expect(await observed.promise).toMatchObject({
    "user-agent": "caller-agent", "accept-encoding": "identity", "x-other": "unchanged",
  });
});

test("bounds the direct TLS handshake stage without a response deadline", async () => {
  closeAntigravityTransport();
  const previousTls = process.env.AGY_TLS_HANDSHAKE_TIMEOUT_MS;
  process.env.AGY_TLS_HANDSHAKE_TIMEOUT_MS = "100";
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    // Accept TCP but deliberately never complete a TLS handshake.
  });
  const port = await listen(server);
  try {
    const pending = antigravityFetch(`https://127.0.0.1:${port}/`, post()).catch(
      (error: unknown) => error,
    );
    expect(await pending).toMatchObject({
      code: "ETIMEDOUT", message: "Antigravity TLS handshake timed out.",
    });
  } finally {
    if (previousTls === undefined) delete process.env.AGY_TLS_HANDSHAKE_TIMEOUT_MS;
    else process.env.AGY_TLS_HANDSHAKE_TIMEOUT_MS = previousTls;
    for (const socket of sockets) socket.destroy();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
    closeAntigravityTransport();
  }
});

test("limits each transport to 100 idle sockets across origins without capping active requests", async () => {
  const waiting: http.ServerResponse[] = [];
  const firstSockets = new Set<net.Socket>();
  const evicted = Promise.withResolvers<void>();
  const first = http.createServer((_request, response) => {
    waiting.push(response);
    // All one hundred requests must be active before any connection goes idle.
    if (waiting.length === 100) {
      for (const pending of waiting) pending.end("ok");
    }
  });
  first.on("connection", (socket) => {
    firstSockets.add(socket);
    socket.once("close", () => {
      firstSockets.delete(socket);
      evicted.resolve();
    });
  });
  const second = http.createServer((_request, response) => response.end("ok"));
  const firstPort = await listen(first);
  const secondPort = await listen(second);
  const options: BunFetchRequestInit = { proxy: false };
  try {
    await Promise.all(Array.from({ length: 100 }, async () => {
      const response = await antigravityFetch(`http://127.0.0.1:${firstPort}`, options);
      expect(await response.text()).toBe("ok");
    }));
    expect(firstSockets.size).toBe(100);
    const otherOrigin = await antigravityFetch(`http://127.0.0.1:${secondPort}`, options);
    expect(await otherOrigin.text()).toBe("ok");
    await evicted.promise;
    expect(firstSockets.size).toBe(99);
  } finally {
    for (const server of [first, second]) {
      server.closeAllConnections();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    }
  }
});
