import { expect, spyOn, test } from "bun:test";
import { streamSimple, type AssistantMessage, type DiscardedAttemptReason, type FetchImpl, type ProviderSessionState, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { GoogleApiError, status as errorStatus } from "@oh-my-pi/pi-ai/error";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { mock } from "node:test";
import { scheduler, setImmediate } from "node:timers/promises";
import { antigravityUserAgent, CCPA_ENDPOINT } from "./auth";
import { fixtureFetch, fixtureRoster, loadExtension, loopbackJson } from "./extension-fixture";
import { clearNativeModels, discoverNativeModels, ensureNativeRoster, rememberNativeModels } from "./native-models";
import { antigravityFetch, closeAntigravityTransport } from "./transport";
import { envelope } from "./wire";

const generationPath = "/v1internal:streamGenerateContent";
const rosterPath = "/v1internal:fetchAvailableModels";
const token = "local-stream-token";

function frame(text: string, finished = false): string {
  return `data: ${JSON.stringify({
    response: {
      candidates: [
        {
          content: { role: "model", parts: [{ text }] },
          ...(finished ? { finishReason: "STOP" } : {}),
        },
      ],
    },
  })}\n\n`;
}

function eventStream(body: string | ReadableStream<Uint8Array>): Response {
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function billedStop(text: string, input: number, output: number): Response {
  const response = {
    candidates: [{ finishReason: "STOP", content: { parts: text ? [{ text }] : [] } }],
    usageMetadata: {
      promptTokenCount: input,
      candidatesTokenCount: output,
      totalTokenCount: input + output,
    },
  };
  return eventStream(`data: ${JSON.stringify({ response })}\n\n`);
}

async function loopbackStream(
  respond: (attempt: number) => Response,
  options: Pick<SimpleStreamOptions, "signal" | "streamIdleTimeoutMs" | "maxRetryDelayMs" |
    "streamFirstEventTimeoutMs" | "onSseEvent" | "providerSessionState" | "headers" |
    "providerRetryWait" | "onProviderRetry" | "onDiscardedAttempt" | "acceptEmptyResponse" | "cacheRetention"> = {},
  modelHeaders?: Record<string, string>,
) {
  const { projected } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new TypeError("Missing fixture model");
  const reasoning = THINKING_EFFORTS.find((effort) => effort === "high");
  if (!reasoning) throw new TypeError("Missing fixture reasoning level");
  const requests: { headers: Headers; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (
        request.method !== "POST" ||
        url.pathname !== generationPath ||
        url.search !== "?alt=sse"
      )
        return new Response(null, { status: 404 });
      requests.push({ headers: request.headers, body: await loopbackJson(request) });
      return respond(requests.length);
    },
  });
  const origin = server.url.origin;
  rememberNativeModels({ token, projectId: "local-fixture" }, {
    models: { [resolveWireModelId(model, reasoning)]: { model: "LOCAL_STREAM_MODEL" } },
  }, origin);
  const send = () => streamSimple(
    { ...model, baseUrl: origin, ...(modelHeaders ? { headers: modelHeaders } : {}) },
    { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] },
    {
      apiKey: JSON.stringify({ token, projectId: "local-fixture" }),
      reasoning,
      signal: AbortSignal.timeout(3_000),
      ...options,
      headers: {
        "User-Agent": "antigravity-omp-local",
        "X-Goog-Api-Key": "foreign-api-key",
        "X-Goog-Api-Client": "foreign-client",
        "X-Session-Id": "foreign-session",
        ...options.headers,
      },
      fetch: fixtureFetch({
        tokens: [token],
        baseUrl: origin,
        async receive(input, init) {
          const localOptions: BunFetchRequestInit = { ...init, proxy: false, redirect: "error" };
          return antigravityFetch(input, localOptions);
        },
      }),
    },
  );
  return {
    stream: send(),
    send,
    requests,
    attempts: () => requests.length,
    async [Symbol.asyncDispose]() {
      // Release socket timers before the caller resets its mocked clock.
      closeAntigravityTransport();
      await server.stop(true);
    },
  };
}

test.each([undefined, "none"] as const)("sends only explicit cache opt-outs (%s)", async (cacheRetention) => {
  await using fixture = await loopbackStream(() => eventStream(frame("OK", true)), cacheRetention ? { cacheRetention } : {});
  expect((await fixture.stream.result()).stopReason).toBe("stop");
  const request = envelope.parse(fixture.requests[0]?.body).request;
  expect(request.cacheControl).toEqual(cacheRetention === "none" ? { mode: "OFF" } : undefined);
});

test("streams CCPA through the public SDK and preserves segmented generation identity", async () => {
  const providerSessionState = new Map<string, ProviderSessionState>();
  const frames: string[] = [];
  await using fixture = await loopbackStream((attempt) => {
    if (attempt === 2) return rateLimit("0");
    if (attempt > 3) return eventStream(frame("Next", true));
    const first = attempt === 1;
    const response = {
      responseId: first ? "execution-first" : "execution-final",
      candidates: [{
        content: { role: "model", parts: [{ text: first ? "First " : "second." }] },
        finishReason: first ? "CONTINUATION" : "STOP",
        ...(first ? { continuationToken: "local-continuation" } : {}),
      }],
      usageMetadata: {
        promptTokenCount: first ? 3 : 5,
        cachedContentTokenCount: first ? 0 : 1,
        cacheWriteTokensDetails: first ? [{ tokenCount: 2 }] : [{ tokenCount: 1 }, { tokenCount: 2 }],
        candidatesTokenCount: 2,
        totalTokenCount: first ? 5 : 7,
      },
    };
    return eventStream(`data: ${JSON.stringify({ response })}\n\n`);
  }, {
    providerSessionState,
    onSseEvent: (event) => { frames.push(event.data); },
    headers: {
      "X-Goog-Request-Reason": "local-context",
      "X-Aicode-Account-Track": "caller-track",
      "X-Goog-User-Project": "local-fixture",
    },
  });
  expect(await fixture.stream.result()).toMatchObject({
    api: "antigravity-cli",
    provider: "google-antigravity",
    model: "gemini-3.8-flash",
    stopReason: "stop",
    content: [{ type: "text", text: "First second." }],
    usage: { input: 2, cacheRead: 1, cacheWrite: 5, output: 4, totalTokens: 12, contextTokens: 7 },
  });
  expect(fixture.attempts()).toBe(3);
  expect(frames).toHaveLength(2);
  expect(JSON.parse(frames[0] ?? "null")).toMatchObject({ response: { responseId: "execution-first" } });
  const [initial, resume, replay] = fixture.requests;
  if (!initial || !resume || !replay) throw new Error("Missing generation segments");
  const { headers } = initial;
  expect(headers.get("user-agent")).toBe(antigravityUserAgent());
  expect(headers.get("authorization")).toBe(`Bearer ${token}`);
  expect(headers.get("content-type")).toBe("application/json");
  expect(headers.get("accept-encoding")).toBe("gzip");
  expect(headers.get("x-goog-request-reason")).toBe("local-context");
  expect(headers.get("x-aicode-account-track")).toBe("consumer");
  expect(headers.get("x-goog-user-project")).toBe("local-fixture");
  for (const name of ["accept", "x-goog-api-key", "x-goog-api-client", "x-session-id"])
    expect(headers.has(name)).toBe(false);

  const body = envelope.parse(initial.body);
  expect(resume.body).toEqual({
    ...body,
    requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    request: { ...body.request, continuationToken: "local-continuation" },
  });
  expect(envelope.parse(resume.body).requestId).not.toBe(body.requestId);
  expect(replay.body).toEqual(resume.body);
  expect(await fixture.send().result()).toMatchObject({ stopReason: "stop" });
  const nextBody = envelope.parse(fixture.requests[3]?.body);
  expect(nextBody.request.labels).toMatchObject({
    last_execution_id: "execution-final",
    last_step_index: "1",
    trajectory_id: body.request.labels.trajectory_id,
  });
  expect(nextBody.requestId).not.toBe(body.requestId);
});

test.each([undefined, {
  "X-Goog-Request-Reason": "",
  "X-Aicode-Account-Track": "",
  "X-Goog-User-Project": "",
}])("always sends the native account track and omits other absent or empty context headers: %j", async (headers) => {
  await using fixture = await loopbackStream(() => eventStream(frame("OK", true)), headers ? { headers } : {});
  expect((await fixture.stream.result()).stopReason).toBe("stop");
  expect(fixture.requests[0]?.headers.get("x-aicode-account-track")).toBe("consumer");
  for (const name of ["x-goog-request-reason", "x-goog-user-project"])
    expect(fixture.requests[0]?.headers.has(name)).toBe(false);
});

test("sends the native agent request type through public streamSimple without a payload hook", async () => {
  await using fixture = await loopbackStream(() => eventStream(frame("OK", true)));
  expect(await fixture.stream.result()).toMatchObject({
    stopReason: "stop", content: [{ type: "text", text: "OK" }],
  });
  expect(fixture.requests[0]?.body).toHaveProperty("requestType", "agent");
});

test("allows case-insensitive context overrides but keeps the native account track", async () => {
  await using fixture = await loopbackStream(() => eventStream(frame("OK", true)), {
    headers: { "x-goog-request-reason": "per-call" },
  }, {
    "X-Goog-User-Project": "model-project",
    "X-Goog-Request-Reason": "model-reason",
    "X-Aicode-Account-Track": "model-track",
    Authorization: "Bearer foreign",
    Cookie: "foreign=session",
    "X-Api-Key": "foreign-key",
  });
  expect((await fixture.stream.result()).stopReason).toBe("stop");
  const headers = fixture.requests[0]?.headers;
  expect(headers?.get("x-goog-user-project")).toBe("model-project");
  expect(headers?.get("x-goog-request-reason")).toBe("per-call");
  expect(headers?.get("x-aicode-account-track")).toBe("consumer");
  expect(headers?.get("authorization")).toBe(`Bearer ${token}`);
  for (const name of ["cookie", "x-api-key", "x-goog-api-key", "x-goog-api-client", "x-session-id"])
    expect(headers?.has(name)).toBe(false);
});

function rateLimit(retryAfter: string): Response {
  return Response.json(
    { error: { message: "Local rate limit" } },
    { status: 429, headers: { "retry-after": retryAfter } },
  );
}

test("recovers a loopback rate limit when the server requests an immediate retry", async () => {
  await using fixture = await loopbackStream((attempt) =>
    attempt === 1 ? rateLimit("0") : eventStream(frame("OK", true)),
  );
  expect(await fixture.stream.result()).toMatchObject({
    stopReason: "stop",
    content: [{ type: "text", text: "OK" }],
  });
  expect(fixture.attempts()).toBe(2);
});

test.each([
  { name: "stops on a body-only non-retryable quota error", attempts: 1 },
  { name: "retries a structured transient rate limit", reason: "RATE_LIMIT_EXCEEDED", attempts: 2 },
  {
    name: "retries when the reason is not in an ErrorInfo detail",
    detailType: "type.googleapis.com/google.rpc.QuotaFailure",
    attempts: 2,
  },
  { name: "retries HTTP 503 even when the body reports quota exhaustion", status: 503, attempts: 2 },
  { name: "honors an explicit retry header", shouldRetry: "true", attempts: 2 },
  { name: "honors an explicit no-retry header", shouldRetry: "false", reason: "RATE_LIMIT_EXCEEDED", attempts: 1 },
])("$name", async ({
  status = 429, reason = "NON_RETRYABLE_QUOTA_EXCEEDED",
  detailType = "type.googleapis.com/google.rpc.ErrorInfo", shouldRetry, attempts,
}) => {
  const headers = new Headers({ "retry-after": "0" });
  if (shouldRetry !== undefined) headers.set("x-should-retry", shouldRetry);
  await using fixture = await loopbackStream((attempt) => attempt === 1
    ? Response.json({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "local quota limit",
        details: [{ "@type": detailType, reason }],
      },
    }, { status, headers })
    : eventStream(frame("OK", true)),
  );
  const result = await fixture.stream.result();
  expect(fixture.attempts()).toBe(attempts);
  if (attempts === 1) {
    expect(result).toMatchObject({ stopReason: "error", errorStatus: status });
    expect(result.errorMessage).toContain("local quota limit");
    expect(result.errorMessage).toContain(reason);
  } else {
    expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK" }] });
  }
});

test.each(["initial", "continuation"])("shutdown cancels a 429 backoff on the %s leg", async (leg) => {
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const wait = spyOn(scheduler, "wait").mockImplementation((_delay, options) => {
    waiting.resolve();
    return raceWithSignal(release.promise, options?.signal);
  });
  try {
    const rateLimitedAttempt = leg === "initial" ? 1 : 2;
    await using fixture = await loopbackStream((attempt) => {
      if (attempt === rateLimitedAttempt) return rateLimit("1");
      if (attempt > rateLimitedAttempt) return eventStream(frame("OK", true));
      return eventStream('data: {"response":{"candidates":[{"content":{"parts":[{"text":"First "}]},' +
        '"finishReason":"CONTINUATION","continuationToken":"local-continuation"}]}}\n\n');
    });
    await waiting.promise;
    expect(fixture.attempts()).toBe(rateLimitedAttempt);
    closeAntigravityTransport();
    release.resolve();
    const result = await fixture.stream.result();
    expect(fixture.attempts()).toBe(rateLimitedAttempt);
    expect(result.stopReason).toBe("aborted");
    expect(await fixture.send().result()).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: "OK" }],
    });
    expect(fixture.attempts()).toBe(rateLimitedAttempt + 1);
  } finally {
    release.resolve();
    wait.mockRestore();
  }
});

test("reports billed empty usage exactly once before replacing the attempt", async () => {
  const discarded: { message: AssistantMessage; reason: DiscardedAttemptReason }[] = [];
  const sequence: string[] = [];
  await using fixture = await loopbackStream(
    (attempt) => attempt === 1 ? billedStop("", 3, 0) : billedStop("OK", 5, 2),
    {
      onProviderRetry: ({ attempt, delayMs }) => { sequence.push(`notify ${attempt} ${delayMs}`); },
      providerRetryWait: async (delayMs) => { sequence.push(`wait ${delayMs}`); },
      onDiscardedAttempt: (message, reason) => {
        sequence.push("discard");
        discarded.push({ message, reason });
      },
    },
  );
  const result = await fixture.stream.result();
  expect(fixture.attempts()).toBe(2);
  expect(sequence).toEqual(["notify 1 500", "wait 500", "discard"]);
  expect(result).toMatchObject({
    stopReason: "stop", content: [{ type: "text", text: "OK" }],
    usage: { input: 5, output: 2, totalTokens: 7 },
  });
  result.usage.input = 99;
  result.usage.cost.total = 99;
  expect(discarded).toEqual([{
    message: expect.objectContaining({
      stopReason: "stop", content: [],
      usage: expect.objectContaining({ input: 3, output: 0, totalTokens: 3, cost: expect.objectContaining({ total: 0 }) }),
    }),
    reason: "empty-completion",
  }]);
});

test("notifies before every unbilled empty retry wait with the SDK attempt budget", async () => {
  const sequence: unknown[] = [];
  const discarded = spyOn({ report: (_message: AssistantMessage) => {} }, "report");
  await using fixture = await loopbackStream(
    (attempt) => attempt < 3 ? eventStream(frame("", true)) : eventStream(frame("OK", true)),
    {
      onProviderRetry: ({ attempt, maxAttempts, reason, delayMs }, model) => {
        sequence.push([attempt, maxAttempts, reason, delayMs, model?.id]);
      },
      providerRetryWait: async (delayMs) => { sequence.push(delayMs); },
      onDiscardedAttempt: discarded,
    },
  );
  expect(await fixture.stream.result()).toMatchObject({
    stopReason: "stop", content: [{ type: "text", text: "OK" }],
  });
  expect(fixture.attempts()).toBe(3);
  expect(sequence).toEqual([
    [1, 3, "empty completion", 500, "gemini-3.8-flash"], 500,
    [2, 3, "empty completion", 1_000, "gemini-3.8-flash"], 1_000,
  ]);
  expect(discarded).not.toHaveBeenCalled();
});

test("keeps billed empty usage on the result when shutdown interrupts its retry wait", async () => {
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const discarded = spyOn({ report: (_message: AssistantMessage) => {} }, "report");
  await using fixture = await loopbackStream(
    (attempt) => attempt === 1 ? billedStop("", 3, 0) : billedStop("OK", 5, 2),
    {
      providerRetryWait: async (_delay, signal) => {
        waiting.resolve();
        return raceWithSignal(release.promise, signal);
      },
      onDiscardedAttempt: discarded,
    },
  );
  try {
    await waiting.promise;
    closeAntigravityTransport();
    release.resolve();
    const result = await fixture.stream.result();
    expect(fixture.attempts()).toBe(1);
    expect(result).toMatchObject({ stopReason: "aborted", usage: { input: 3, totalTokens: 3 } });
    expect(discarded).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});

test("returns accepted billed empty stops without reporting a discarded attempt", async () => {
  const discarded = spyOn({ report: (_message: AssistantMessage) => {} }, "report");
  const retry = spyOn({ notify: () => {} }, "notify");
  await using fixture = await loopbackStream(() => billedStop("", 3, 0), {
    acceptEmptyResponse: true,
    onProviderRetry: retry,
    onDiscardedAttempt: discarded,
  });
  expect(await fixture.stream.result()).toMatchObject({
    stopReason: "stop", content: [], usage: { input: 3, totalTokens: 3 },
  });
  expect(fixture.attempts()).toBe(1);
  expect(retry).not.toHaveBeenCalled();
  expect(discarded).not.toHaveBeenCalled();
});

test("does not replay when the server asks for a delay past the four-minute retry cap", async () => {
  await using fixture = await loopbackStream(() => rateLimit("241"));
  expect(await fixture.stream.result()).toMatchObject({ stopReason: "error", errorStatus: 429 });
  expect(fixture.attempts()).toBe(1);
});

test.each([0, 1_000])("preserves an explicit retry delay cap of %i ms", async (maxRetryDelayMs) => {
  await using fixture = await loopbackStream(() => rateLimit("2"), { maxRetryDelayMs });
  expect(await fixture.stream.result()).toMatchObject({ stopReason: "error", errorStatus: 429 });
  expect(fixture.attempts()).toBe(1);
});

test("does not retry a permission denial as a missing scope or transient failure", async () => {
  await using fixture = await loopbackStream(() =>
    Response.json(
      { error: { code: 403, status: "PERMISSION_DENIED", message: "Local permission denied" } },
      { status: 403, headers: { "retry-after": "0" } },
    ),
  );
  const result = await fixture.stream.result();
  expect(result).toMatchObject({ stopReason: "error", errorStatus: 403 });
  expect(result.errorMessage).toContain("Local permission denied");
  expect(fixture.attempts()).toBe(1);
});

const challenge = 'Bearer realm="ccpa-fixture"';

function authResponse(status: number, pull: NonNullable<UnderlyingSource<Uint8Array>["pull"]>): Response {
  return new Response(new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }), {
    status, headers: { "www-authenticate": challenge, "content-type": "application/json" },
  });
}

function brokenAuthResponse(status: number): Response {
  return authResponse(status, (body) => { body.error(new TypeError("truncated auth response")); });
}

test.each([401, 403])("keeps a known HTTP %i from an unreadable roster body at both discovery entry points", async (status) => {
  const originalFetch = globalThis.fetch;
  const fetcher: FetchImpl = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.href).toBe(`${CCPA_ENDPOINT}${rosterPath}`);
    return brokenAuthResponse(status);
  };
  globalThis.fetch = Object.assign(fetcher, { preconnect: originalFetch.preconnect });
  try {
    const credentials = { token: `unreadable-roster-${status}`, projectId: "local-project" };
    const catalog: unknown = await discoverNativeModels(credentials).catch((error: unknown) => error);
    const lazy: unknown = await ensureNativeRoster(credentials, CCPA_ENDPOINT, undefined, fetcher)
      .catch((error: unknown) => error);
    expect({
      catalog,
      lazy: lazy instanceof GoogleApiError ? [lazy.status, lazy.headers?.get("www-authenticate")] : lazy,
    }).toEqual({ catalog: [], lazy: [status, challenge] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test.each([
  { name: "preserves HTTP 401 after the diagnostic deadline", status: 401 },
  { name: "preserves HTTP 403 after the diagnostic deadline", status: 403 },
  { name: "honors originating discovery shutdown during the diagnostic read", status: 401, shutdown: true },
  { name: "times out before response headers", status: undefined },
])("$name at both roster discovery entry points", async ({ status, shutdown }) => {
  const originalFetch = globalThis.fetch;
  const waiting = Promise.withResolvers<void>();
  let blocked = 0;
  const markBlocked = () => {
    if (++blocked === 2) waiting.resolve();
  };
  const fetcher: FetchImpl = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.href).toBe(`${CCPA_ENDPOINT}${rosterPath}`);
    const requestSignal = init?.signal;
    if (!requestSignal) throw new TypeError("Missing request signal");
    if (status === undefined) {
      markBlocked();
      return raceWithSignal(new Promise<Response>(() => {}), requestSignal);
    }
    return authResponse(status, (body) => {
      requestSignal.addEventListener("abort", () => { body.error(requestSignal.reason); }, { once: true });
      markBlocked();
    });
  };
  mock.timers.enable({ apis: ["setTimeout"] });
  // Bun's native AbortSignal.timeout does not use the mocked JavaScript clock.
  const deadline = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Roster deadline expired", "TimeoutError")), ms);
    return controller.signal;
  });
  globalThis.fetch = Object.assign(fetcher, { preconnect: originalFetch.preconnect });
  try {
    const credentials = { token: `stalled-roster-${status ?? "preheaders"}`, projectId: "local-project" };
    const catalogResult = discoverNativeModels(credentials).catch((error: unknown) => error);
    const lazyResult = ensureNativeRoster(credentials, CCPA_ENDPOINT, undefined, fetcher).catch((error: unknown) => error);
    const firstResult = Promise.race([catalogResult, lazyResult]);
    await Promise.race([
      waiting.promise,
      firstResult.then((result) => { throw new Error(`Roster settled before waiting: ${String(result)}`); }),
    ]);
    mock.timers.tick(9_999);
    expect(await Promise.race([firstResult, setImmediate("pending")])).toBe("pending");
    if (shutdown) clearNativeModels();
    else mock.timers.tick(1);
    const [catalog, lazy] = await Promise.race([
      Promise.all([catalogResult, lazyResult]),
      setImmediate().then(() => { throw new Error("Roster still pending after interruption"); }),
    ]);
    if (shutdown || status === undefined) {
      const name = shutdown ? "AbortError" : "TimeoutError";
      expect(catalog).toMatchObject({ name });
      expect(lazy).toMatchObject({ name });
    } else {
      expect({
        catalog,
        lazy: lazy instanceof GoogleApiError ? [lazy.status, lazy.headers?.get("www-authenticate")] : lazy,
      }).toEqual({ catalog: [], lazy: [status, challenge] });
    }
  } finally {
    globalThis.fetch = originalFetch;
    deadline.mockRestore();
    mock.timers.reset();
  }
});

test.each([
  { status: 401, refusedPath: rosterPath },
  { status: 403, refusedPath: rosterPath },
  { status: 401, refusedPath: generationPath },
  { status: 403, refusedPath: generationPath },
])("lets SDK recover HTTP $status from an unreadable $refusedPath response", async ({ status, refusedPath }) => {
  const { projected } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new TypeError("Missing fixture model");
  const refusedToken = refusedPath === generationPath ? "fixture-account-token" : "cold-refused-token";
  const recoveredToken = `recovered-fixture-${status}-${refusedPath}`;
  const requests: string[] = [];
  const retryStatuses: (number | undefined)[] = [];
  const stream = streamSimple(model, { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] }, {
    apiKey: ({ error }) => {
      if (error) retryStatuses.push(errorStatus(error));
      return JSON.stringify({ token: error ? recoveredToken : refusedToken, projectId: "fixture-project" });
    },
    fetch: fixtureFetch({
      tokens: [refusedToken, recoveredToken],
      async receive(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        const authorization = new Headers(init?.headers).get("authorization");
        requests.push(`${authorization} ${url.pathname}`);
        if (authorization === `Bearer ${refusedToken}` && url.pathname === refusedPath)
          return brokenAuthResponse(status);
        if (authorization !== `Bearer ${recoveredToken}`) throw new Error("Unexpected recovery credential");
        if (url.pathname === rosterPath) return Response.json(fixtureRoster);
        if (url.pathname === generationPath) return eventStream(frame("OK", true));
        throw new Error(`Unexpected recovery path: ${url.pathname}`);
      },
    }),
  });
  const { stopReason, content } = await stream.result();
  expect({ stopReason, content, retryStatuses, requests }).toEqual({
    stopReason: "stop", content: [{ type: "text", text: "OK" }],
    retryStatuses: [status],
    requests: [
      `Bearer ${refusedToken} ${refusedPath}`,
      `Bearer ${recoveredToken} ${rosterPath}`,
      `Bearer ${recoveredToken} ${generationPath}`,
    ],
  });
});

test.each([rosterPath, generationPath])("keeps caller abort separate while reading %s auth diagnostics", async (path) => {
  const { projected } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new TypeError("Missing fixture model");
  const abort = new AbortController();
  const reading = Promise.withResolvers<void>();
  const retry = spyOn({ resolve: (_error: unknown) => {} }, "resolve");
  const accountToken = path === generationPath ? "fixture-account-token" : "cold-aborted-token";
  const stream = streamSimple(model, { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] }, {
    signal: abort.signal,
    apiKey: ({ error }) => {
      if (error) retry(error);
      return JSON.stringify({ token: accountToken, projectId: "fixture-project" });
    },
    fetch: fixtureFetch({
      tokens: [accountToken],
      async receive(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        expect(url.pathname).toBe(path);
        const requestSignal = init?.signal;
        if (!requestSignal) throw new TypeError("Missing request signal");
        return authResponse(401, (body) => {
          requestSignal.addEventListener("abort", () => { body.error(requestSignal.reason); }, { once: true });
          reading.resolve();
        });
      },
    }),
  });
  await reading.promise;
  abort.abort(new Error("Cancelled diagnostic read"));
  const result = await stream.result();
  expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Cancelled diagnostic read" });
  expect(result.errorStatus).toBeUndefined();
  expect(retry).not.toHaveBeenCalled();
});

test("reports EOF without a final SSE event as an error after delivering the partial text", async () => {
  await using fixture = await loopbackStream(() => eventStream(frame("Partial reply.")));
  let text = "";
  for await (const event of fixture.stream) {
    if (event.type === "text_delta") text += event.delta;
  }
  expect(text).toBe("Partial reply.");
  const result = await fixture.stream.result();
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("without a finish reason");
});

test.each([
  { name: "five-minute default", options: {}, before: 5 * 60_000 - 1, expires: true },
  { name: "ten-minute idle override", options: { streamIdleTimeoutMs: 10 * 60_000 }, before: 6 * 60_000, expires: false },
  { name: "ten-minute first-event deadline", options: { streamIdleTimeoutMs: 10 * 60_000 }, before: 10 * 60_000 - 1, expires: true },
  { name: "explicit first-event override", options: { streamIdleTimeoutMs: 10 * 60_000, streamFirstEventTimeoutMs: 2 * 60_000 }, before: 2 * 60_000 - 1, expires: true },
  { name: "disabled first-event timeout", options: { streamIdleTimeoutMs: 10 * 60_000, streamFirstEventTimeoutMs: 0 }, before: 10 * 60_000 + 1, expires: false },
])("honors the $name before any SSE body bytes arrive", async ({ options, before, expires }) => {
  const { projected } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new TypeError("Missing fixture model");
  const abort = new AbortController();
  const bodyReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const timeoutEnvKeys = ["PI_STREAM_FIRST_EVENT_TIMEOUT_MS", "PI_STREAM_IDLE_TIMEOUT_MS", "PI_OPENAI_STREAM_IDLE_TIMEOUT_MS"] as const;
  const saved = timeoutEnvKeys.map((key) => process.env[key]);
  for (const key of timeoutEnvKeys) delete process.env[key];
  try {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const stream = streamSimple(model, { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] }, {
      ...options,
      apiKey: JSON.stringify({ token: "fixture-account-token", projectId: "fixture-project" }),
      signal: abort.signal,
      fetch: fixtureFetch({
        tokens: ["fixture-account-token"],
        async receive(input) {
          const url = new URL(input instanceof Request ? input.url : input);
          expect(url.pathname).toBe(generationPath);
          // Return headers immediately and wait for a consumer read before advancing the clock.
          return eventStream(new ReadableStream<Uint8Array>({ pull: bodyReady.resolve }, { highWaterMark: 0 }));
        },
      }),
    });
    try {
      const body = await Promise.race([
        bodyReady.promise,
        stream.result().then((result) => { throw new Error(`No body read: ${result.errorMessage}`); }),
      ]);
      mock.timers.tick(before);
      await setImmediate();
      expect(stream.resultSettled).toBe(false);
      if (expires) {
        mock.timers.tick(1);
        const result = await stream.result();
        expect(result.stopReason).toBe("error");
        expect(result.errorMessage).toContain("waiting for the first event");
      } else {
        body.enqueue(new TextEncoder().encode(frame("OK", true)));
        body.close();
        expect(await stream.result()).toMatchObject({
          stopReason: "stop", content: [{ type: "text", text: "OK" }],
        });
      }
    } finally {
      abort.abort();
      await stream.result();
    }
  } finally {
    mock.timers.reset();
    timeoutEnvKeys.forEach((key, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

test.each([
  { name: "native metadata frames", frame: 'data: {"response":{"usageMetadata":{"promptTokenCount":1}}}\n\n' },
  { name: "SSE keepalive comments", frame: ": keep-alive\n\n" },
])("counts $name as transport progress without a text delta", async ({ frame: progressFrame }) => {
  const received = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const bodyReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const progress = new TextEncoder().encode(progressFrame);
  let events = 0;
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    await using fixture = await loopbackStream(() => eventStream(new ReadableStream<Uint8Array>({
      start(controller) {
        bodyReady.resolve(controller);
        controller.enqueue(progress);
      },
    })), {
      streamIdleTimeoutMs: 40,
      streamFirstEventTimeoutMs: 40,
      onSseEvent: () => { received[events++]?.resolve(); },
    });
    const controller = await bodyReady.promise;
    await received[0].promise;
    await setImmediate();
    mock.timers.tick(30);
    controller.enqueue(progress);
    await received[1].promise;
    await setImmediate();
    mock.timers.tick(30);
    await setImmediate();
    expect(fixture.stream.resultSettled).toBe(false);
    controller.enqueue(new TextEncoder().encode(frame("OK", true)));
    controller.close();
    expect(await fixture.stream.result()).toMatchObject({
      stopReason: "stop", content: [{ type: "text", text: "OK" }],
    });
  } finally {
    mock.timers.reset();
  }
});

test.each([
  { name: "five-minute default", timeout: 5 * 60_000 },
  { name: "explicit idle timeout", timeout: 10 * 60_000, streamIdleTimeoutMs: 10 * 60_000 },
])("leaves a silent SSE open until the $name", async ({ timeout, streamIdleTimeoutMs }) => {
  const signal = AbortSignal.timeout(3_000);
  const idleEnvKeys = ["PI_STREAM_IDLE_TIMEOUT_MS", "PI_OPENAI_STREAM_IDLE_TIMEOUT_MS"] as const;
  const savedIdleEnv = idleEnvKeys.map((key) => process.env[key]);
  if (streamIdleTimeoutMs === undefined) for (const key of idleEnvKeys) delete process.env[key];
  try {
    mock.timers.enable({ apis: ["Date", "setTimeout"] });
    await using fixture = await loopbackStream(
      () =>
        eventStream(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(frame("Partial reply.")));
            },
          }),
        ),
      { signal, ...(streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs }) },
    );
    let partial: string | undefined;
    for await (const event of fixture.stream) {
      if (event.type !== "text_delta") continue;
      partial = event.delta;
      break;
    }
    expect(partial).toBe("Partial reply.");

    mock.timers.tick(timeout - 1);
    await setImmediate();
    expect(fixture.stream.resultSettled).toBe(false);

    mock.timers.tick(1);
    const result = await fixture.stream.result();
    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("stalled while waiting for the next event");
  } finally {
    mock.timers.reset();
    if (streamIdleTimeoutMs === undefined) idleEnvKeys.forEach((key, index) => {
      const value = savedIdleEnv[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
});

test("preserves an explicitly disabled idle timeout", async () => {
  const controller = new AbortController();
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  try {
    await using fixture = await loopbackStream(
      () =>
        eventStream(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(new TextEncoder().encode(frame("Partial reply.")));
            },
          }),
        ),
      { signal: controller.signal, streamIdleTimeoutMs: 0 },
    );
    for await (const event of fixture.stream) {
      if (event.type === "text_delta") break;
    }
    mock.timers.tick(5 * 60_000 + 1);
    await setImmediate();
    expect(fixture.stream.resultSettled).toBe(false);
    controller.abort();
    expect(await fixture.stream.result()).toMatchObject({ stopReason: "aborted" });
  } finally {
    controller.abort();
    mock.timers.reset();
  }
});
