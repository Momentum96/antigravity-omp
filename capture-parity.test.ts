import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { gunzipSync } from "node:zlib";
import { CCPA_ENDPOINT } from "./auth";
import { bytes, protobuf } from "./extension-fixture";
import { requestGzipMinimum } from "./native-config-store";
import { clearNativeControlState, type NativeControlEvent, warmNativeControlPlane, writeTrajectoryAcls } from "./native-control";
import { resolveNativeClientIdentity } from "./native-identity";
import { sendNativeTelemetry } from "./native-telemetry";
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
  await sendNativeTelemetry(credentials.token, "startup", fetcher);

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
  expect(events).toHaveLength(25);
  expect(Math.abs(Date.now() - Number(batch.one(4)))).toBeLessThan(5_000);
  expect(events.every((event) => Math.abs(Date.now() - Number(event.one(1))) < 10_000)).toBe(true);
  const raw = Buffer.from(body).toString("latin1");
  expect(raw).toContain("LS_BINARY_STARTUP");
  expect(raw).toContain("hub_store_load_succeeded");
  expect(raw).toContain("pre_invocation");
  expect(raw).not.toContain("00000000-0000-4000-8000-");
  expect(new Set(raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []).size).toBe(9);

  const summary = protobuf(report?.body);
  expect(summary.one(2)).toBe(2992n);
  expect(summary.one(1)).toEqual(Uint8Array.of(8, 16));
  const reportEvent = protobuf(summary.one(3));
  const reportSource = protobuf(reportEvent.one(6));
  const upload = protobuf(reportSource.one(10));
  expect(upload.one(12)).toBe(2747n);
  const stats = protobuf(upload.one(16));
  expect(stats.one(11)).toBe(25n);
  expect(stats.one(12)).toBe(200n);
  expect(stats.one(20)).toBe(BigInt(body.length));
});

test("randomizes captured generation telemetry UUIDs and timestamps on every send", async () => {
  const discovery = capture(({ url }) => {
    if (url === ccpa + "loadCodeAssist") return Response.json({ paidTier: { id: "g1-pro-tier" } });
    if (url === ccpa + "fetchUserInfo") return Response.json({ regionCode: "KR" });
    return undefined;
  });
  await warmNativeControlPlane(credentials, discovery.fetcher);
  const { calls, fetcher } = capture();
  await sendNativeTelemetry(credentials.token, "generation", fetcher);
  await sendNativeTelemetry(credentials.token, "generation", fetcher);

  expect(calls).toHaveLength(4);
  const mainBodies = [bytes(calls[0]?.body), bytes(calls[2]?.body)];
  expect(mainBodies[0]).not.toEqual(mainBodies[1]);
  for (const body of mainBodies) {
    const batch = protobuf(body);
    expect(batch.one(2)).toBe(2747n);
    expect(batch.all(3)).toHaveLength(20);
    expect(Math.abs(Date.now() - Number(batch.one(4)))).toBeLessThan(5_000);
    const raw = Buffer.from(body).toString("latin1");
    expect(raw).toContain("post_invocation");
    expect(raw).toContain("MODEL_PLACEHOLDER_M532");
    expect(raw).not.toContain("00000000-0000-4000-8000-");
    const uuids = new Set(raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []);
    expect(uuids.size).toBe(3);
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
