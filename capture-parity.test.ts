import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { mock } from "node:test";
import { gunzipSync } from "node:zlib";
import { CCPA_ENDPOINT } from "./auth";
import { bytes, protobuf } from "./extension-fixture";
import { requestGzipMinimum } from "./native-config-store";
import { clearNativeControlState, type NativeControlEvent, warmNativeControlPlane, writeTrajectoryAcls } from "./native-control";
import { resolveNativeClientIdentity } from "./native-identity";
import { sendNativeTelemetry } from "./native-telemetry";
import { createNativeTelemetryContext } from "./native-telemetry-context";
import { antigravityFetch, closeAntigravityTransport } from "./transport";
import { endpoint, post } from "./transport-fixture";

const credentials = { token: "capture-token", projectId: "capture-project" };
const authorization = `Bearer ${credentials.token}`;
const ccpa = `${CCPA_ENDPOINT}/v1internal:`;
const configUrl = "https://aicode.googleapis.com/v1alpha:fetchConfig";
const telemetryUrl = "https://play.googleapis.com/log";
const os = process.platform === "win32" ? "windows" : process.platform;
const arch = process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
const env = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of ["AGY_GZIP_REQUEST_MIN_BYTES", "AICODE_ENDPOINT_URL"]) {
    env.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  clearNativeControlState();
  closeAntigravityTransport();
  for (const [name, value] of env) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

interface Call {
  url: string;
  method: string;
  headers: Headers;
  http2: boolean;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

function capture(respond?: (call: Call) => Response | Promise<Response> | undefined) {
  const calls: Call[] = [];
  const fetcher: FetchImpl = async (input, init) => {
    const call: Call = {
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      http2: !!init && "http2" in init && init.http2 === true,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      signal: init?.signal,
    };
    calls.push(call);
    return respond?.(call) ?? Response.json({});
  };
  return { calls, fetcher };
}

function expectControlHeaders(call: Call) {
  const { version, cl } = resolveNativeClientIdentity();
  expect(call.headers.get("authorization")).toBe(authorization);
  expect(call.headers.get("x-aicode-account-track")).toBe("consumer");
  expect(call.headers.get("user-agent")).toBe(
    `antigravity/cli/${version} (aidev_client; os_type=${os}; arch=${arch}; cl=${cl}; auth_method=consumer)`,
  );
  expect(call.headers.get("content-type")).toBe(call.method === "POST" ? "application/json" : null);
  expect(call.http2).toBe(false);
}

test("warms each authenticated account once with project controls and two bodyless config GETs", async () => {
  const { calls, fetcher } = capture(({ url }) => {
    if (url === ccpa + "listExperiments") {
      return Response.json({ flags: [{ name: "gzip-request-min-bytes", intValue: "1024" }] });
    }
    return undefined;
  });
  const events: NativeControlEvent[] = [];
  const joined: NativeControlEvent[] = [];
  // The fixture clock advances once per outbound request.
  const clock = spyOn(Date, "now").mockImplementation(() => calls.length);
  try {
    await Promise.all([
      warmNativeControlPlane(credentials, fetcher, (event) => events.push(event)),
      warmNativeControlPlane(credentials, fetcher, (event) => joined.push(event)),
    ]);
  } finally {
    clock.mockRestore();
  }

  const project = { project: credentials.projectId };
  expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
    ["POST", ccpa + "loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }],
    ["POST", ccpa + "fetchAdminControls", project],
    ["POST", ccpa + "fetchUserInfo", project],
    ["POST", ccpa + "retrieveUserQuotaSummary", project],
    ["POST", ccpa + "listExperiments", project],
    ["GET", configUrl, undefined],
    ["GET", configUrl, undefined],
  ]);
  expect(events).toEqual([
    "load_code_assist", "fetch_admin_controls", "fetch_user_info", "retrieve_user_quota_summary",
    "list_experiments", "fetch_config", "fetch_config",
  ].flatMap((name, i) => [
    { name: `${name}_start`, timeMs: i },
    { name: `${name}_done`, timeMs: i + 1 },
  ]));
  expect(joined).toEqual([]);
  for (const call of calls) expectControlHeaders(call);
  let configRequests = 0;
  const other = capture(({ url }) => {
    if (url !== configUrl) return undefined;
    const intValue = ++configRequests === 1 ? "4096" : "2048";
    return Response.json({
      experimentConfig: { experimentFlags: [{ name: "gzip-request-min-bytes", intValue }] },
    });
  });
  await warmNativeControlPlane({ ...credentials, token: "other" }, other.fetcher);
  expect(requestGzipMinimum([["authorization", "Bearer other"]])).toBe("4096");
  expect(requestGzipMinimum([["Authorization", authorization]])).toBe("1024");
  expect(requestGzipMinimum([["authorization", "Bearer unrelated"]])).toBe("");
  expect(requestGzipMinimum([])).toBe("");
});

test("writes one ACL per endpoint and trajectory, sharing overlapping writes", async () => {
  const pending = Promise.withResolvers<Response>();
  const { calls, fetcher } = capture(({ body }) => {
    if (body && typeof body === "object" && "trajectoryId" in body && body.trajectoryId === "first") {
      return pending.promise;
    }
    return undefined;
  });
  await warmNativeControlPlane(credentials, fetcher);
  calls.length = 0;
  const caller = capture();
  const custom = "https://other.invalid/ccpa";
  const first = writeTrajectoryAcls(credentials, "first");
  let acknowledged = false;
  const duplicate = writeTrajectoryAcls(credentials, "first", CCPA_ENDPOINT + "///", caller.fetcher).then(() => acknowledged);
  const other = writeTrajectoryAcls(credentials, "first", custom + "///", caller.fetcher);
  await writeTrajectoryAcls(credentials, "second");
  acknowledged = true;
  pending.resolve(Response.json({}));
  await Promise.all([first, other]);
  expect(await duplicate).toBe(true);
  await writeTrajectoryAcls(credentials, "first");
  await writeTrajectoryAcls(credentials, "first", custom);
  expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
    ["POST", ccpa + "writeTrajectoryAcls", { trajectoryId: "first" }],
    ["POST", ccpa + "writeTrajectoryAcls", { trajectoryId: "second" }],
  ]);
  expect(caller.calls.map(({ method, url, body }) => [method, url, body])).toEqual([
    ["POST", custom + "/v1internal:writeTrajectoryAcls", { trajectoryId: "first" }],
  ]);
  for (const call of [...calls, ...caller.calls]) expectControlHeaders(call);
});

test("sends captured startup telemetry inside a dynamic envelope", async () => {
  const discovery = capture(({ url }) => {
    if (url === ccpa + "loadCodeAssist") return Response.json({ paidTier: { id: "g1-pro-tier" }, currentTier: { id: "current-tier" } });
    if (url === ccpa + "fetchUserInfo") return Response.json({ regionCode: "KR" });
    return undefined;
  });
  await warmNativeControlPlane(credentials, discovery.fetcher);
  const { calls, fetcher } = capture();
  const context = createNativeTelemetryContext({
    accountKey: "capture-account",
    cascadeId: "11111111-1111-4111-8111-111111111111",
    trajectoryId: "22222222-2222-4222-8222-222222222222",
    requestTraceId: "33333333-3333-4333-8333-333333333333",
  });
  await sendNativeTelemetry(credentials.token, "startup", fetcher, context);

  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.url).toBe(telemetryUrl);
    expect(call.method).toBe("POST");
    expect(call.http2).toBe(true);
    expect(call.headers.get("user-agent")).toBe("Go-http-client/2.0");
    expect(call.headers.get("content-type")).toBe("application/octet-stream");
    expect(call.headers.has("x-aicode-account-track")).toBe(false);
  }
  const [main, report] = calls;
  expect(main?.headers.get("authorization")).toBe(authorization);
  expect(report?.headers.has("authorization")).toBe(false);

  const body = bytes(main?.body);
  const batch = protobuf(body);
  expect(batch.one(2)).toBe(2747n);
  const client = protobuf(batch.one(1));
  expect(client.one(1)).toBe(16n);
  const info = protobuf(client.one(3));
  const { version } = resolveNativeClientIdentity();
  expect(info.text(3)).toBe(os);
  expect(info.text(6)).toBe(version);
  expect(info.text(10)).toBe("antigravity-cli");

  const events = batch.all(3).map(protobuf);
  expect(events).toHaveLength(14);
  expect(Math.abs(Date.now() - Number(batch.one(4)))).toBeLessThan(5_000);
  expect(events.every((event) => Math.abs(Date.now() - Number(event.one(1))) < 10_000)).toBe(true);
  const raw = Buffer.from(body).toString("latin1");
  expect(raw).toContain("LS_BINARY_STARTUP");
  expect(raw).toContain("hub_store_load_succeeded");
  expect(raw).not.toContain("print_mode_invoked");
  expect(raw).not.toContain("aicode_parity_diff");
  expect(raw).not.toContain("LS_ERROR");
  expect(raw).not.toContain("00000000-0000-4000-8000-");
  expect(raw).toContain(context.cascadeId);
  expect(raw).toContain(context.trajectoryId);
  expect(raw).toContain(context.installation.installationId);

  const summary = protobuf(report?.body);
  expect(summary.one(2)).toBe(2992n);
  expect(summary.one(1)).toEqual(Uint8Array.of(8, 16));
  const reportEvent = protobuf(summary.one(3));
  const reportSource = protobuf(reportEvent.one(6));
  const upload = protobuf(reportSource.one(10));
  expect(upload.one(12)).toBe(2747n);
  const stats = protobuf(upload.one(16));
  expect(stats.one(11)).toBe(14n);
  expect(stats.one(12)).toBe(200n);
  expect(stats.one(20)).toBe(BigInt(body.length));
  expect(stats.one(21)).toBe(BigInt(body.length));
});

test("materializes generation telemetry from the actual execution context", async () => {
  const discovery = capture(({ url }) => {
    if (url === ccpa + "loadCodeAssist") return Response.json({ paidTier: { id: "g1-pro-tier" } });
    if (url === ccpa + "fetchUserInfo") return Response.json({ regionCode: "KR" });
    return undefined;
  });
  await warmNativeControlPlane(credentials, discovery.fetcher);
  const { calls, fetcher } = capture();
  const context = createNativeTelemetryContext({
    accountKey: "capture-account",
    cascadeId: "44444444-4444-4444-8444-444444444444",
    trajectoryId: "55555555-5555-4555-8555-555555555555",
    requestTraceId: "66666666-6666-4666-8666-666666666666",
    requestId: "agent/cascade/1/trajectory/1",
    responseId: "live-response-id",
    model: "gemini-test-high",
    modelName: "Gemini Test (High)",
    modelEnum: "MODEL_TEST",
    tier: "live-tier",
    region: "US",
    durationMs: 321,
    firstTokenMs: 123,
  });
  await sendNativeTelemetry(credentials.token, "generation", fetcher, context);

  expect(calls).toHaveLength(2);
  const body = bytes(calls[0]?.body);
  const batch = protobuf(body);
  expect(batch.one(2)).toBe(2747n);
  expect(batch.all(3)).toHaveLength(17);
  expect(Math.abs(Date.now() - Number(batch.one(4)))).toBeLessThan(5_000);
  const raw = Buffer.from(body).toString("latin1");
  expect(raw).toContain("post_invocation");
  expect(raw).toContain("MODEL_TEST");
  expect(raw).not.toContain("MODEL_PLACEHOLDER_M532");
  expect(raw).not.toContain("s0Eia6LSN8Wz9tMP4NvqqAc");
  expect(raw).not.toContain("c43bbb89e7de48d28e4c04585484890c");
  expect(raw).not.toContain("00000000-0000-4000-8000-");
  expect(raw).toContain(context.cascadeId);
  expect(raw).toContain(context.trajectoryId);
  expect(raw).toContain(context.requestTraceId);
  expect(raw).toContain("live-response-id");
  expect(raw).toContain("gemini-test-high");
  expect(raw).toContain("live-tier");
});

test("serializes telemetry batches per runtime and reports actual bridge wire bytes", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const { calls, fetcher } = capture(({ headers }) => {
    if (!headers.has("authorization")) return undefined;
    if (calls.length === 1) {
      started.resolve();
      return release.promise;
    }
    return Object.assign(new Response(null, { status: 204 }), { wireBytes: 888 });
  });
  const context = createNativeTelemetryContext({
    accountKey: "capture-account",
    cascadeId: "11111111-1111-4111-8111-111111111111",
    trajectoryId: "22222222-2222-4222-8222-222222222222",
  });
  const first = sendNativeTelemetry(credentials.token, "startup", fetcher, context);
  const second = sendNativeTelemetry(credentials.token, "generation", fetcher, context);
  await started.promise;
  expect(calls).toHaveLength(1);
  release.resolve(Object.assign(new Response(null, { status: 202 }), { wireBytes: 777 }));
  await Promise.all([first, second]);
  expect(calls.map(({ headers }) => headers.get("authorization"))).toEqual([authorization, null, authorization, null]);
  for (const [index, marker, status, wireBytes] of [
    [0, "LS_BINARY_STARTUP", 202n, 777n],
    [2, "post_invocation", 204n, 888n],
  ] as const) {
    const body = bytes(calls[index]?.body);
    expect(Buffer.from(body).toString("latin1")).toContain(marker);
    const report = protobuf(calls[index + 1]?.body);
    const upload = protobuf(protobuf(protobuf(report.one(3)).one(6)).one(10));
    const stats = protobuf(upload.one(16));
    expect(stats.one(12)).toBe(status);
    expect(stats.one(20)).toBe(BigInt(body.byteLength));
    expect(stats.one(21)).toBe(wireBytes);
  }
});

test("failed batches send no reports and do not block subsequent telemetry", async () => {
  await warmNativeControlPlane(credentials, capture().fetcher);
  const { calls, fetcher } = capture(() => {
    if (calls.length === 1) return new Response(null, { status: 503 });
    if (calls.length === 2) throw new Error("offline");
    return undefined;
  });
  await Promise.all([
    sendNativeTelemetry(credentials.token, "startup", fetcher),
    sendNativeTelemetry(credentials.token, "generation", fetcher),
    sendNativeTelemetry(credentials.token, "generation", fetcher),
  ]);
  expect(calls.map(({ body }) => protobuf(body).one(2))).toEqual([2747n, 2747n, 2747n, 2992n]);
});

test("replacing an expired runtime drops its pending report and queued generation", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const old = capture(() => {
      started.resolve();
      return pending.promise;
    });
    const { token } = credentials;
    await warmNativeControlPlane({ token, expiresAt: Date.now() + 100 }, old.fetcher);
    const startup = sendNativeTelemetry(token, "startup");
    const generation = sendNativeTelemetry(token, "generation");
    await started.promise;
    mock.timers.tick(100);
    const replacement = capture();
    await warmNativeControlPlane({ token }, replacement.fetcher);
    pending.resolve(Response.json({}));
    await Promise.all([startup, generation, sendNativeTelemetry(token, "startup")]);
    expect(old.calls).toHaveLength(1);
    expect(replacement.calls.map(({ body }) => protobuf(body).one(2))).toEqual([2747n, 2992n]);
  } finally {
    mock.timers.reset();
  }
});

test("clearing a pending warmup prevents further controls and stale gzip settings", async () => {
  const { calls, fetcher } = capture(({ url }) => {
    if (url !== configUrl) return undefined;
    clearNativeControlState();
    return Response.json({ experimentConfig: { experimentFlags: [{ name: "gzip-request-min-bytes", intValue: "2048" }] } });
  });
  const events: string[] = [];
  await warmNativeControlPlane(credentials, fetcher, ({ name }) => events.push(name));
  expect(events.filter((name) => name.startsWith("fetch_config_"))).toEqual(["fetch_config_start", "fetch_config_done"]);
  expect(calls.filter(({ url }) => url === configUrl)).toHaveLength(1);
  expect(calls.at(-1)?.signal?.aborted).toBe(true);
  expect(requestGzipMinimum([["authorization", authorization]])).toBe("");
});

test("shutdown cancels a pending upload without sending a report", async () => {
  const { calls, fetcher } = capture(({ url }) => {
    if (url === telemetryUrl) clearNativeControlState();
    return undefined;
  });
  await warmNativeControlPlane(credentials, fetcher);
  calls.length = 0;
  await sendNativeTelemetry(credentials.token, "generation");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.signal?.aborted).toBe(true);
});

test("applies the second fetchConfig gzip threshold to authenticated generation bodies", async () => {
  let configRequests = 0;
  const { fetcher } = capture(({ url }) => {
    if (url !== configUrl || ++configRequests !== 2) return undefined;
    return Response.json({ experimentConfig: { experimentFlags: [{ name: "gzip-request-min-bytes", intValue: "1024" }] } });
  });
  await warmNativeControlPlane(credentials, fetcher);
  const observed = Promise.withResolvers<{ encoding: string | undefined; body: Buffer }>();
  await using target = await endpoint((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      observed.resolve({ encoding: request.headers["content-encoding"], body: Buffer.concat(chunks) });
      response.end("ok");
    });
  });
  const body = JSON.stringify({ text: "capture-parity ".repeat(200) });
  const response = await antigravityFetch(target.url, post({
    body,
    headers: { Authorization: authorization, "Content-Type": "application/json" },
  }));
  expect(await response.text()).toBe("ok");
  const received = await observed.promise;
  expect(received.encoding).toBe("gzip");
  expect(gunzipSync(received.body).toString()).toBe(body);
});
