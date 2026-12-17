import { expect, test } from "bun:test";
import { streamSimple, unregisterCustomApis, type FetchImpl, type Model, type SimpleStreamOptions, type ToolChoice } from "@oh-my-pi/pi-ai";
import { GoogleApiError, isAuthRetryableError, status as errorStatus } from "@oh-my-pi/pi-ai/error";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts, requireSupportedEffort, resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { fixtureFetch, fixtureRoster, loadExtension, loopbackJson } from "./extension-fixture";
import { antigravityUserAgent, CCPA_ENDPOINT } from "./auth";
import { clearNativeModels, discoverNativeModels, ensureNativeRoster, nativeModelDetails, nativeWireModel } from "./native-models";
import { antigravityFetch } from "./transport";
import { outboundWireUuid } from "./native-wire-identity";
import { envelope } from "./wire";

const cases: { id: string; choice?: ToolChoice; modelProvider?: string; mode?: string; names?: string[] }[] = [
  { id: "gemini-3.8-flash" },
  { id: "gemini-3.8-flash", choice: "auto", mode: "VALIDATED" },
  { id: "gemini-3.8-flash", choice: "auto", modelProvider: "MODEL_PROVIDER_OPENAI", mode: "AUTO" },
  { id: "claude-sonnet-5-5", choice: "auto", mode: "AUTO" },
  { id: "claude-sonnet-5-5", choice: "none", mode: "NONE" },
  { id: "claude-sonnet-5-5", choice: "required", mode: "ANY" },
  {
    id: "claude-sonnet-5-5",
    choice: { type: "function", name: "read" },
    mode: "ANY",
    names: ["read_file", "read"],
  },
  { id: "claude-sonnet-4-6", choice: "auto", mode: "AUTO" },
];

const probePath = "/v1internal:fetchAvailableModels";
const generationPath = "/v1internal:streamGenerateContent?alt=sse";
const aclPath = "/v1internal:writeTrajectoryAcls";
const telemetryUrl = "https://play.googleapis.com/log";

function generate(model: Model, options: SimpleStreamOptions) {
  return streamSimple(model, { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] }, options).result();
}

function okGeneration() {
  return new Response(
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n',
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function fixtureKey(token: string, projectId = "roster-test-project") {
  return JSON.stringify({ token, projectId });
}

test.each(["initial", "recovery"].flatMap((phase) => [false, true].map((shutdown) => ({ phase, shutdown }))))(
  "keeps SDK credentials in their owning extension lifetime ($phase, shutdown=$shutdown)", async ({ phase, shutdown }) => {
  const fixture = await loadExtension();
  const model = fixture.projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new Error("Missing Flash fixture model");
  const recovering = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const receiver: FetchImpl = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = `${url.pathname}${url.search}`;
    const authorization = new Headers(init?.headers).get("authorization");
    calls.push(`${authorization} ${path}`);
    if (path === probePath) return Response.json(fixtureRoster);
    if (path !== generationPath) throw new Error(`Unexpected request ${path}`);
    return authorization === "Bearer fixture-account-token"
      ? new Response(null, { status: 401 }) : okGeneration();
  };
  const pending = generate(model, {
    signal: fixture.signal,
    apiKey: async ({ error }) => {
      if (!error && phase === "recovery") return fixtureKey("fixture-account-token", "fixture-project");
      recovering.resolve();
      await release.promise;
      return fixtureKey("recovered-owner-token");
    },
    fetch: fixtureFetch({ tokens: ["fixture-account-token", "recovered-owner-token"], receive: receiver }),
  });
  try {
    await recovering.promise;
    if (shutdown) fixture.close();
    expect(fixture.signal.aborted).toBe(shutdown);
    const fresh = shutdown ? await loadExtension() : undefined;
    release.resolve();
    const result = await pending;
    expect(calls).toEqual([
      ...(phase === "recovery" ? [`Bearer fixture-account-token ${generationPath}`] : []),
      ...(!shutdown ? [
        `Bearer recovered-owner-token ${probePath}`,
        `Bearer recovered-owner-token ${generationPath}`,
      ] : []),
    ]);
    if (shutdown && phase === "recovery") {
      // OMP reports the captured 401 when cancellation prevents a replay.
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toContain("401");
    } else {
      expect(result.stopReason).toBe(shutdown ? "aborted" : "stop");
    }
    if (fresh) {
      const freshModel = fresh.projected.find(({ id }) => id === model.id);
      if (!freshModel) throw new Error("Missing fresh Flash fixture model");
      const freshResult = await generate(freshModel, {
        apiKey: fixtureKey("fresh-owner-token"),
        fetch: fixtureFetch({ tokens: ["fresh-owner-token"], receive: receiver }),
      });
      expect(freshResult.stopReason).toBe("stop");
      expect(calls.slice(phase === "recovery" ? 1 : 0)).toEqual([
        `Bearer fresh-owner-token ${probePath}`, `Bearer fresh-owner-token ${generationPath}`,
      ]);
    }
  } finally {
    release.resolve();
  }
});

test.each([false, true].flatMap((startSession) => [false, true].map((nullable) => ({ startSession, nullable }))))(
  "uses a stable cached API with or without session events (session=$startSession, nullable=$nullable)", async ({ startSession, nullable }) => {
  const previous = await loadExtension();
  const restored: Model[] = JSON.parse(JSON.stringify(previous.projected));
  const cachedModels = nullable ? restored.map((model) => ({ ...model, contextWindow: null, maxTokens: null })) : restored;
  const selected = cachedModels.find(({ id }) => id === "gemini-3.8-flash");
  if (!selected) throw new Error("Missing cached Flash");
  previous.close();
  unregisterCustomApis("antigravity-extension-test");
  const current = await loadExtension([], {
    cachedModels,
    startSession,
    selectedModel: selected,
  });
  const model = current.projected.find(({ id }) => id === selected.id);
  if (!model) throw new Error("Missing restored model");
  expect(model.api).toBe(current.registration.api);
  expect(model.api).toBe("antigravity-cli");
  expect(model.api).toBe(selected.api);
  expect(current.selectedModel?.api).toBe(current.registration.api);
  const calls: string[] = [];
  const result = await generate(model, {
    apiKey: fixtureKey("restored-cache-token"),
    fetch: fixtureFetch({
      tokens: ["restored-cache-token"],
      receive: async (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const path = `${url.pathname}${url.search}`;
        calls.push(path);
        if (path === probePath) return Response.json(fixtureRoster);
        if (path === generationPath) return okGeneration();
        throw new Error(`Unexpected restored-cache request ${path}`);
      },
    }),
  });
  expect(result.stopReason).toBe("stop");
  expect(calls).toEqual([probePath, generationPath]);
});

test("keeps fresh discovered limits instead of bootstrap capacities", async () => {
  const row = { ...fixtureRoster.models["gemini-3.8-flash-high"], maxTokens: 200000, maxOutputTokens: 64000 };
  const fixture = await loadExtension([{
    token: "limit-refresh-token", accountId: "limits", projectId: "limit-project",
    roster: { models: { "gemini-3.8-flash-high": row } },
  }]);
  row.maxTokens = 128000;
  row.maxOutputTokens = 32000;
  await fixture.refresh();
  expect(fixture.projected.find(({ id }) => id === "gemini-3.8-flash")).toMatchObject({
    contextWindow: 128000, maxTokens: 32000,
  });
});

test("does not cancel another provider through the shutdown context", async () => {
  const source = (await loadExtension()).projected[0];
  if (!source) throw new Error("Missing provider isolation fixture");
  const other = buildModel({
    ...toModelSpec(source),
    id: "other-model", provider: "other-provider", api: "google-generative-ai",
  });
  const fixture = await loadExtension(undefined, { selectedModel: other });
  fixture.close();
  expect(fixture.signal.aborted).toBe(false);
});

test("dispatches prefixed CCPA operations natively without capturing unrelated fetches", async () => {
  const fallback: string[] = [];
  const received: { path: string; length: string | null; encoding: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      await request.text();
      received.push({
        path: new URL(request.url).pathname,
        length: request.headers.get("content-length"),
        encoding: request.headers.get("transfer-encoding"),
      });
      return new Response("native");
    },
  });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      fallback.push(new URL(input instanceof Request ? input.url : input).pathname);
      return new Response("previous");
    }, { preconnect: original.preconnect });
    const fixture = await loadExtension([]);
    for (const operation of ["streamGenerateContent", "loadCodeAssist"]) {
      expect(await (await fetch(`${server.url.origin}/ccpa/v1internal:${operation}`, {
        method: "POST", body: "{}", proxy: false, headers: { "User-Agent": antigravityUserAgent() },
      })).text()).toBe("native");
    }
    expect(await (await fetch(`${server.url.origin}/ccpa/v1internal:streamGenerateContent`, {
      method: "POST", body: "{}", proxy: false, headers: { "User-Agent": "another-provider" },
    })).text()).toBe("previous");
    expect(await (await fetch(`${server.url.origin}/ccpa/v1internal-not-an-operation`, {
      method: "POST", body: "{}", proxy: false, headers: { "User-Agent": antigravityUserAgent() },
    })).text()).toBe("previous");
    expect(received).toEqual([
      { path: "/ccpa/v1internal:streamGenerateContent", length: null, encoding: "chunked" },
      { path: "/ccpa/v1internal:loadCodeAssist", length: "2", encoding: null },
    ]);
    expect(fallback).toEqual([
      "/ccpa/v1internal:streamGenerateContent", "/ccpa/v1internal-not-an-operation",
    ]);
    fixture.close();
  } finally {
    globalThis.fetch = original;
    await server.stop(true);
  }
});

test("routes host-wrapped CCPA and AICode requests without capturing unrelated userinfo", async () => {
  const received: unknown[] = [];
  const fallback: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      received.push({
        path: new URL(request.url).pathname,
        method: request.method,
        userAgent: request.headers.get("user-agent"),
        accountTrack: request.headers.get("x-aicode-account-track"),
        authorization: request.headers.get("authorization"),
      });
      return new Response("native");
    },
  });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      fallback.push(new URL(input instanceof Request ? input.url : input).pathname);
      return new Response("previous");
    }, { preconnect: original.preconnect });
    const fixture = await loadExtension([]);
    const hostWrapper = Object.assign(
      (input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit & { http2?: boolean }) => globalThis.fetch(input, init),
      { preconnect: globalThis.fetch.preconnect },
    );
    const ccpa = await hostWrapper(`${server.url.origin}/ccpa/v1internal:loadCodeAssist`, {
      method: "POST", body: "{}", proxy: false, headers: { "User-Agent": antigravityUserAgent() },
    });
    expect(await ccpa.text()).toBe("native");
    const request = new Request(`${server.url.origin}/ccpa/v1internal:loadCodeAssist`, {
      method: "POST",
      body: "{}",
      headers: { "User-Agent": antigravityUserAgent(), "X-Aicode-Account-Track": "host-track" },
    });
    const fromRequest = await hostWrapper(request, { proxy: false });
    expect(await fromRequest.text()).toBe("native");
    const config = await hostWrapper(`${server.url.origin}/v1alpha:fetchConfig`, {
      method: "GET",
      proxy: false,
      headers: { "User-Agent": antigravityUserAgent(), "X-Aicode-Account-Track": "consumer" },
    });
    expect(await config.text()).toBe("native");
    const unrelatedUserinfo = `${server.url.origin}/oauth2/v2/userinfo`;
    const other = await hostWrapper(unrelatedUserinfo, {
      proxy: false,
      headers: { "User-Agent": "Go-http-client/1.1" },
    });
    expect(await other.text()).toBe("previous");
    const native = { userAgent: antigravityUserAgent(), accountTrack: "consumer", authorization: null };
    expect(received).toEqual([
      { path: "/ccpa/v1internal:loadCodeAssist", method: "POST", ...native },
      { path: "/ccpa/v1internal:loadCodeAssist", method: "POST", ...native },
      { path: "/v1alpha:fetchConfig", method: "GET", ...native },
    ]);
    expect(fallback).toEqual(["/oauth2/v2/userinfo"]);
    fixture.close();
  } finally {
    globalThis.fetch = original;
    await server.stop(true);
  }
});

test("keeps host headers on native model discovery and generation", async () => {
  const received: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      received.push({
        path,
        hostHeader: request.headers.get("x-host-header"),
        accountTrack: request.headers.get("x-aicode-account-track"),
      });
      if (path === probePath) return Response.json(fixtureRoster);
      if (path === generationPath) return okGeneration();
      return new Response(null, { status: 404 });
    },
  });
  const original = globalThis.fetch;
  const unexpected: string[] = [];
  const rejectRequest = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    unexpected.push(new URL(input instanceof Request ? input.url : input).href);
    throw new Error("Expected native loopback transport");
  }, { preconnect: original.preconnect });
  try {
    globalThis.fetch = rejectRequest;
    const fixture = await loadExtension();
    const { projected } = fixture;
    const source = projected.find(({ id }) => id === "gemini-3.8-flash");
    if (!source) throw new Error("Missing Flash fixture model");
    const model = buildModel({ ...toModelSpec(source), baseUrl: server.url.origin });
    const hostWrapper: FetchImpl = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== server.url.origin) return rejectRequest(input);
      const headers = new Headers(init?.headers);
      headers.set("x-host-header", "decorated");
      return globalThis.fetch(input, { ...init, headers, proxy: false });
    };
    const result = await generate(model, {
      apiKey: fixtureKey("host-wrapper-token"),
      fetch: fixtureFetch({ tokens: ["host-wrapper-token"], baseUrl: model.baseUrl, receive: hostWrapper }),
    });
    expect(unexpected).toEqual([]);
    expect(result.stopReason).toBe("stop");
    expect(received).toEqual([
      { path: probePath, hostHeader: "decorated", accountTrack: "consumer" },
      { path: generationPath, hostHeader: "decorated", accountTrack: "consumer" },
    ]);
    fixture.close();
  } finally {
    globalThis.fetch = original;
    await server.stop(true);
  }
});

test.each(cases)(
  "sends native $id tool choice $choice as $mode to the HTTP receiver",
  async ({ id, choice, modelProvider, mode, names }) => {
    const { payloadHook, projected } = await loadExtension();
    let headers = new Headers();
    let body: unknown;
    let discovery: { headers: Headers; body: unknown } | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/v1internal:fetchAvailableModels") {
          discovery = { headers: request.headers, body: await loopbackJson(request) };
          return Response.json(modelProvider ? { models: {
            ...fixtureRoster.models,
            "gemini-3.8-flash-high": { ...fixtureRoster.models["gemini-3.8-flash-high"], modelProvider },
          } } : fixtureRoster);
        }
        headers = request.headers;
        body = await loopbackJson(request);
        return new Response(
          'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n',
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    try {
      const source = projected.find((model) => model.id === id);
      if (!source) throw new Error(`Missing model ${id}`);
      const model = buildModel({ ...toModelSpec(source), baseUrl: server.url.origin });
      const reasoning = THINKING_EFFORTS.find((effort) => effort === "high");
      if (!reasoning) throw new Error("Missing high thinking effort");
      const stream = streamSimple(
        model,
        {
          messages: [{ role: "user", content: "Reply OK", timestamp: 0 }],
          tools: [
            {
              name: "inspect",
              description: "Inspect a path",
              parameters: {
                type: "object",
                title: "Path lookup",
                properties: { path: { type: "string" } },
              },
            },
            {
              name: "read",
              description: "Read a path",
              parameters: { type: "object", properties: { path: { type: "string" } } },
            },
          ],
        },
        {
          apiKey: JSON.stringify({ token: "local-test-token", projectId: "test-project" }),
          fetch: fixtureFetch({ tokens: ["local-test-token"], baseUrl: model.baseUrl, receive: antigravityFetch }),
          reasoning,
          ...(choice ? { toolChoice: choice } : {}),
          onPayload: (payload) => {
            if (typeof payloadHook !== "function") throw new Error("Missing payload hook");
            return payloadHook(
              { payload },
              {
                model,
                sessionManager: { getSessionId: () => "http-session", getBranch: () => [] },
              },
            );
          },
        },
      );
      for await (const event of stream) {
        if (event.type === "error") throw new Error(event.error.errorMessage);
      }
      expect((await stream.result()).content).toContainEqual({ type: "text", text: "OK" });
      expect(discovery?.headers.get("user-agent")).toBe(antigravityUserAgent());
      expect(discovery?.headers.get("authorization")).toBe("Bearer local-test-token");
      expect(discovery?.body).toEqual({ project: "test-project" });
      expect(headers.get("user-agent")).toBe(antigravityUserAgent());
      expect(headers.has("accept")).toBe(false);
      expect(headers.has("anthropic-beta")).toBe(false);
      expect(headers.get("authorization")).toBe("Bearer local-test-token");
      const wire = envelope.parse(body);
      expect(wire).toMatchObject({
        requestType: "agent",
        model:
          id === "claude-sonnet-4-6"
            ? id
            : id === "gemini-3.8-flash"
              ? "gemini-3.8-flash-high"
              : "claude-sonnet-5-5-high",
        request: {
          sessionId: "-3750763034362895579",
          labels: {
            cascade_id: outboundWireUuid("http-session", "cascade"),
            root_cascade_id: outboundWireUuid("http-session", "cascade"),
            model_enum:
              id === "claude-sonnet-4-6"
                ? "MODEL_PLACEHOLDER_M35"
                : id === "gemini-3.8-flash"
                  ? "MODEL_PLACEHOLDER_M318"
                  : "MODEL_PLACEHOLDER_M405",
          },
          generationConfig:
            id === "claude-sonnet-4-6"
              ? {
                  maxOutputTokens: 64000,
                  thinkingConfig: { includeThoughts: true, thinkingBudget: 1024 },
                }
              : {
                  maxOutputTokens: id === "gemini-3.8-flash" ? 65536 : 128000,
                  thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
                },
        },
      });
      expect(wire.request.toolConfig?.functionCallingConfig).toEqual(
        mode ? { mode, ...(names ? { allowedFunctionNames: names } : {}) } : undefined,
      );
      expect(
        wire.request.tools?.flatMap((tool) =>
          tool.functionDeclarations.map((declaration) => declaration.name),
        ),
      ).toEqual(["inspect", "read_file", "read"]);
      expect(wire.request.tools?.[0]?.functionDeclarations).toEqual([
        {
          name: "inspect",
          description: "Inspect a path",
          parameters: {
            type: "OBJECT",
            title: "Path lookup",
            properties: { path: { type: "STRING" } },
          },
        },
      ]);
    } finally {
      await server.stop(true);
    }
  },
);

test("preserves host limits on discovered models and leaves other providers alone", async () => {
  const { modifyModels, projected } = await loadExtension();
  const source = projected.find((model) => model.id === "claude-sonnet-5-5");
  if (!source) throw new Error("Missing discovered model");
  const other = buildModel({ ...toModelSpec(source), api: "google-generative-ai", provider: "google" });
  const live = {
    ...source,
    contextWindow: 123456,
    maxTokens: 9876,
  };
  const rows = modifyModels([live, other]);
  expect(rows.find((model) => model.provider === source.provider && model.id === source.id)).toEqual(live);
  expect(rows.find((model) => model.provider === "google")).toBe(other);
});

test("unions live selectors without borrowing an account's wire rows", async () => {
  const flash = fixtureRoster.models["gemini-3.8-flash-high"];
  const { projected, registration } = await loadExtension([
    {
      token: "account-a-token",
      accountId: "account-a",
      projectId: "project-a",
      roster: { models: { "gemini-3.8-flash-high": flash } },
    },
    {
      token: "account-b-token",
      accountId: "account-b",
      projectId: "project-b",
      roster: {
        imageGenerationModelIds: ["image-only"],
        models: {
          "gemini-3.8-flash-low": { ...flash, model: "B_LOW", thinkingLevel: 1 },
          "private-selector": { model: "B_PRIVATE", displayName: "Account B only", maxTokens: 12345, maxOutputTokens: 4567 },
          "disabled-selector": { model: "UNAVAILABLE", disabled: true },
          "image-only": { model: "IMAGE_OUTPUT" },
        },
      },
    },
  ]);
  expect(projected.map((model) => model.id).sort()).toEqual(["gemini-3.8-flash", "private-selector"]);
  const model = projected.find((row) => row.id === "gemini-3.8-flash");
  const privateModel = projected.find((row) => row.id === "private-selector");
  if (!model || !privateModel) throw new Error("Missing account model");
  expect(model.accountAccess).toEqual({ "account-a": {}, "account-b": {} });
  expect(model.api).toBe(registration.api);
  expect(privateModel).toMatchObject({
    name: "Account B only", contextWindow: 12345, maxTokens: 4567, accountAccess: { "account-b": {} },
  });
  const accountB = { token: "account-b-token", projectId: "project-b" };
  const b = nativeWireModel(accountB, model);
  const high = THINKING_EFFORTS.find((effort) => effort === "high");
  if (!high) throw new Error("Missing high thinking effort");
  const wireId = resolveWireModelId(b, high);
  expect(wireId).toBe("gemini-3.8-flash-low");
  expect(nativeModelDetails(accountB, wireId).model).toBe("B_LOW");
  expect(() => nativeWireModel({ token: "account-a-token", projectId: "project-a" }, privateModel))
    .toThrow("does not advertise private-selector");
});

test.each([false, true])("unions public effort tiers while retaining each account's wire capabilities (reverse=%s)", async (reverse) => {
  const accounts = ["high", "xhigh"].map((effort) => ({
    token: `${effort}-union-token`,
    accountId: effort,
    projectId: `${effort}-project`,
    roster: { models: { [`gemini-4-hydrogen-${effort}`]: {
      ...fixtureRoster.models["gemini-4-argon-high"], model: effort, thinkingLevel: effort === "high" ? 3 : 7,
    } } },
  }));
  const { projected } = await loadExtension(reverse ? accounts.toReversed() : accounts);
  const model = projected.find(({ id }) => id === "gemini-4-hydrogen");
  const effort = THINKING_EFFORTS.find((value) => value === "xhigh");
  if (!model || !effort) throw new Error("Missing union fixture model or effort");
  expect(getSupportedEfforts(model)).toEqual(THINKING_EFFORTS.filter((value) => value === "high" || value === "xhigh"));
  expect(requireSupportedEffort(model, effort)).toBe(effort);
  for (const account of accounts) {
    const calls: unknown[] = [];
    const result = await generate(model, {
      apiKey: JSON.stringify({ token: account.token, projectId: account.projectId }),
      reasoning: effort,
      fetch: fixtureFetch({
        tokens: [account.token],
        receive: async (_input, init) => {
          const body = envelope.parse(await new Response(init?.body).json());
          calls.push({ model: body.model, generationConfig: body.request.generationConfig });
          return okGeneration();
        },
      }),
    });
    expect(result.stopReason).toBe("stop");
    expect(calls).toEqual([{
      model: `gemini-4-hydrogen-${account.accountId}`,
      generationConfig: expect.objectContaining({
        thinkingConfig: expect.objectContaining({ thinkingLevel: account.accountId.toUpperCase() }),
      }),
    }]);
  }
});

test.each([false, true])("unions reasoning across bare/thinking accounts without changing private capabilities (reverse=%s)", async (reverse) => {
  const accounts = [false, true].map((thinking) => ({
    token: `${thinking}-reasoning-token`,
    accountId: String(thinking),
    projectId: `${thinking}-project`,
    roster: { models: { [`claude-sonnet-4-5${thinking ? "-thinking" : ""}`]: {
      ...fixtureRoster.models["claude-sonnet-4-6"], supportsThinking: thinking,
    } } },
  }));
  const { projected } = await loadExtension(reverse ? accounts.toReversed() : accounts);
  const model = projected.find(({ id }) => id === "claude-sonnet-4-5");
  const high = THINKING_EFFORTS.find((effort) => effort === "high");
  if (!model || !high) throw new Error("Missing reasoning union fixture");
  expect(model.reasoning).toBe(true);
  expect(requireSupportedEffort(model, high)).toBe(high);
  for (const [index, account] of accounts.entries()) {
    const calls: unknown[] = [];
    const result = await generate(model, {
      apiKey: JSON.stringify({ token: account.token, projectId: account.projectId }),
      reasoning: high,
      fetch: fixtureFetch({
        tokens: [account.token],
        receive: async (_input, init) => {
          const body = envelope.parse(await new Response(init?.body).json());
          calls.push({ model: body.model, generationConfig: body.request.generationConfig });
          return okGeneration();
        },
      }),
    });
    expect(result.stopReason).toBe("stop");
    expect(calls).toEqual([{
      model: `claude-sonnet-4-5${index === 1 ? "-thinking" : ""}`,
      generationConfig: expect.objectContaining({
        thinkingConfig: expect.objectContaining({ includeThoughts: index === 1 }),
      }),
    }]);
  }
});

test.each([401, 403, 503])("does not switch native discovery hosts after HTTP %s", async (status) => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push(new URL(input instanceof Request ? input.url : input).href);
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe('{"project":"local-project"}');
    return new Response(null, { status });
  }, { preconnect: original.preconnect });
  try {
    const pending = discoverNativeModels({ token: "local-no-fallback-token", projectId: "local-project" });
    if (status === 503) {
      const error: unknown = await pending.catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: expect.stringContaining("HTTP 503") });
    } else expect(await pending).toEqual([]);
    expect(calls).toEqual([`${CCPA_ENDPOINT}/v1internal:fetchAvailableModels`]);
  } finally {
    globalThis.fetch = original;
    clearNativeModels();
  }
});

test("uses the native empty model-probe body when no project is supplied", async () => {
  const original = globalThis.fetch;
  let body: RequestInit["body"];
  globalThis.fetch = Object.assign(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    body = init?.body;
    return Response.json({ models: {} });
  }, { preconnect: original.preconnect });
  try {
    expect(await discoverNativeModels({ token: "local-probe-token" })).toEqual([]);
    expect(body).toBe("{}");
  } finally {
    globalThis.fetch = original;
    clearNativeModels();
  }
});

test("(roster boundary) probes, writes the hooked trajectory ACL and generates at each selected endpoint", async () => {
  const { projected } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new Error("Missing Flash fixture model");
  const customOrigin = "https://roster-custom.invalid";
  const customModel = { ...model, baseUrl: `${customOrigin}///` };
  const defaultOrigin = CCPA_ENDPOINT.replace(/\/+$/, "");
  const token = "endpoint-shared-token";
  const trajectoryId = "hooked-trajectory";
  const requests: unknown[] = [];
  const receiver: FetchImpl = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const endpoint = `${url.origin}${url.pathname}${url.search}`;
    const wireId = url.origin === customOrigin ? "gemini-3.8-flash-low" : "gemini-3.8-flash-high";
    const authorization = new Headers(init?.headers).get("authorization");
    if (endpoint === customOrigin + probePath || endpoint === defaultOrigin + probePath) {
      requests.push({ endpoint, authorization, method: init?.method, body: init?.body });
      return Response.json({ models: { [wireId]: {
        ...fixtureRoster.models["gemini-3.8-flash-high"],
        model: url.origin === customOrigin ? "CUSTOM_LOW" : "DEFAULT_HIGH",
      } } });
    }
    const wire = envelope.parse(await new Response(init?.body).json());
    requests.push({
      endpoint, authorization, method: init?.method, model: wire.model,
      modelEnum: wire.request.labels.model_enum, trajectoryId: wire.request.labels.trajectory_id,
    });
    return okGeneration();
  };
  const options = (baseUrl: string): SimpleStreamOptions => {
    const send = fixtureFetch({ tokens: [token], baseUrl, receive: receiver });
    return {
      apiKey: fixtureKey(token),
      onPayload(payload) {
        const wire = envelope.parse(payload);
        wire.request.labels.trajectory_id = trajectoryId;
        return wire;
      },
      fetch(input, init) {
        const endpoint = input instanceof Request ? input.url : String(input);
        if (endpoint.endsWith(aclPath)) {
          const authorization = new Headers(init?.headers).get("authorization");
          requests.push({ endpoint, authorization, method: init?.method, body: init?.body });
        }
        return send(input, init);
      },
    };
  };
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(receiver, { preconnect: original.preconnect });
  try {
    const first = await generate(customModel, options(customModel.baseUrl));
    const account = { token, projectId: "roster-test-project" };
    expect(nativeWireModel(account, customModel).baseUrl).toBe(customModel.baseUrl);
    expect(nativeWireModel(account, { ...customModel, baseUrl: customOrigin }).requestModelId).toBe("gemini-3.8-flash-low");
    const second = await generate(model, options(model.baseUrl));
    const acl = { authorization: `Bearer ${token}`, method: "POST", body: JSON.stringify({ trajectoryId }) };
    expect(requests).toEqual([
      { endpoint: `${customOrigin}${probePath}`, authorization: `Bearer ${token}`, method: "POST", body: '{"project":"roster-test-project"}' },
      { endpoint: `${customOrigin}${aclPath}`, ...acl },
      { endpoint: `${customOrigin}${generationPath}`, authorization: `Bearer ${token}`, method: "POST", model: "gemini-3.8-flash-low", modelEnum: "CUSTOM_LOW", trajectoryId },
      { endpoint: `${defaultOrigin}${probePath}`, authorization: `Bearer ${token}`, method: "POST", body: '{"project":"roster-test-project"}' },
      { endpoint: `${defaultOrigin}${aclPath}`, ...acl },
      { endpoint: `${defaultOrigin}${generationPath}`, authorization: `Bearer ${token}`, method: "POST", model: "gemini-3.8-flash-high", modelEnum: "DEFAULT_HIGH", trajectoryId },
    ]);
    expect(first.content).toContainEqual({ type: "text", text: "OK" });
    expect(second.content).toContainEqual({ type: "text", text: "OK" });
  } finally {
    globalThis.fetch = original;
  }
});

test.each(["cold", "refreshed"])("(roster boundary) uses only the caller transport for a %s token", async (scenario) => {
  const { projected, discoveryRequests } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new Error("Missing Flash fixture model");
  const fallback: string[] = [];
  const calls: { url: string; auth: string | null; body: RequestInit["body"] }[] = [];
  const token = `${scenario}-override-token`;
  const configBase = (process.env.AICODE_ENDPOINT_URL?.trim() || "https://aicode.googleapis.com").replace(/\/+$/, "");
  const controls = [
    ...["loadCodeAssist", "fetchAdminControls", "fetchUserInfo", "retrieveUserQuotaSummary", "listExperiments"]
      .map((operation) => `${CCPA_ENDPOINT}/v1internal:${operation}`),
    `${configBase}/v1alpha:fetchConfig`,
    `${configBase}/v1alpha:fetchConfig`,
  ];
  const send = fixtureFetch({
    tokens: ["fixture-account-token", token],
    async receive(input, init) {
      const url = input instanceof Request ? input.url : String(input);
      const auth = new Headers(init?.headers).get("authorization");
      if (init?.method !== "POST") throw new Error("Expected a model POST");
      if (url === `${model.baseUrl}${probePath}` && auth === `Bearer ${token}`) return Response.json(fixtureRoster);
      if (url !== `${model.baseUrl}${generationPath}`) throw new Error(`Unexpected request ${url}`);
      return auth === "Bearer fixture-account-token" ? new Response(null, { status: 401 }) : okGeneration();
    },
  });
  const expectedReports = 1;
  const uploaded = Promise.withResolvers<void>();
  let reports = 0;
  const original = globalThis.fetch;
  try {
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      fallback.push(input instanceof Request ? input.url : String(input));
      throw new Error("The caller transport did not authorize this request");
    }, { preconnect: original.preconnect });
    const result = await generate(model, {
      apiKey: ({ error }) => !error && scenario === "refreshed"
        ? fixtureKey("fixture-account-token", "fixture-project") : fixtureKey(token),
      fetch(input, init) {
        const url = input instanceof Request ? input.url : String(input);
        const auth = new Headers(init?.headers).get("authorization");
        calls.push({ url, auth, body: init?.body });
        if (url === telemetryUrl && auth === null && ++reports === expectedReports) uploaded.resolve();
        return send(input, init);
      },
    });
    expect(result.stopReason).toBe("stop");
    const invocation = (auth: string) => [
      [auth, `${model.baseUrl}${aclPath}`],
      [auth, `${model.baseUrl}${generationPath}`],
      [auth, telemetryUrl],
    ];
    // Upload reports are asynchronous. Only the authenticated batches bracket generation.
    expect(calls.filter(({ auth }) => auth !== null).map(({ url, auth }) => [auth, url])).toEqual([
      ...(scenario === "refreshed" ? [
        ["Bearer fixture-account-token", `${model.baseUrl}${aclPath}`],
        ["Bearer fixture-account-token", `${model.baseUrl}${generationPath}`],
      ] : []),
      ...[`${model.baseUrl}${probePath}`, ...controls].map((url) => [`Bearer ${token}`, url]),
      ...invocation(`Bearer ${token}`),
    ]);
    await raceWithSignal(uploaded.promise, AbortSignal.timeout(1_000));
    expect(calls.filter(({ auth }) => auth === null).map(({ url }) => url))
      .toEqual(Array.from({ length: expectedReports }, () => telemetryUrl));
    expect(fallback).toEqual([]);
    expect(discoveryRequests).toEqual([`${CCPA_ENDPOINT}${probePath}`, ...controls, telemetryUrl, telemetryUrl]);
  } finally {
    globalThis.fetch = original;
  }
});

test.each([401, 403])("(roster boundary) keeps HTTP %s for lazy lookup and SDK auth retry, not catalog listing", async (refusal) => {
  const { projected } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model) throw new Error("Missing Flash fixture model");
  const rejectedToken = "roster-refused-token";
  const recoveredToken = "roster-recovered-token";
  const credentials = { token: rejectedToken, projectId: "roster-test-project" };
  const refHeaders = { "www-authenticate": 'Bearer realm="roster-fixture"' };
  const calls: string[] = [];
  const retryStatuses: (number | undefined)[] = [];
  const receiver: FetchImpl = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = `${url.pathname}${url.search}`;
    const auth = new Headers(init?.headers).get("authorization");
    calls.push(`${auth} ${path}`);
    if (path === probePath) {
      return auth === `Bearer ${rejectedToken}`
        ? Response.json({ error: { message: "Roster refused" } }, { status: refusal, headers: refHeaders })
        : Response.json(fixtureRoster);
    }
    if (path === generationPath && auth === `Bearer ${recoveredToken}`) return okGeneration();
    throw new Error(`Unexpected request ${path}`);
  };
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(receiver, { preconnect: original.preconnect });
  try {
    expect(await discoverNativeModels(credentials)).toEqual([]);
    const lazyFailure: unknown = await ensureNativeRoster(credentials, CCPA_ENDPOINT).catch((error: unknown) => error);
    const result = await generate(model, {
      apiKey: ({ error }) => {
        if (!error) return fixtureKey(rejectedToken);
        retryStatuses.push(errorStatus(error));
        return fixtureKey(recoveredToken);
      },
      fetch: fixtureFetch({ tokens: [recoveredToken], receive: receiver }),
    });
    expect({
      lazyFailure: lazyFailure instanceof GoogleApiError
        ? [lazyFailure.status, lazyFailure.headers?.get("www-authenticate"), isAuthRetryableError(lazyFailure)]
        : lazyFailure,
      retryStatuses,
      calls,
      stopReason: result.stopReason,
    }).toEqual({
      lazyFailure: [refusal, refHeaders["www-authenticate"], true],
      retryStatuses: [refusal],
      calls: [
        `Bearer ${rejectedToken} ${probePath}`,
        `Bearer ${rejectedToken} ${probePath}`,
        `Bearer ${rejectedToken} ${probePath}`,
        `Bearer ${recoveredToken} ${probePath}`,
        `Bearer ${recoveredToken} ${generationPath}`,
      ],
      stopReason: "stop",
    });
  } finally {
    globalThis.fetch = original;
  }
});

test.each([
  { prefix: "gemini-4-hydrogen", name: "tiered-only", members: ["tiered-high", "tiered-xhigh"], expected: ["tiered-high", "tiered-xhigh"], levels: ["HIGH", "XHIGH"] },
  { prefix: "gemini-4-hydrogen", name: "normal-only", members: ["high", "xhigh"], expected: ["high", "xhigh"], levels: ["HIGH", "XHIGH"] },
  { prefix: "gemini-4-hydrogen", name: "mixed", members: ["high", "tiered-high", "tiered-xhigh"], expected: ["high", "tiered-xhigh"], levels: ["HIGH", "XHIGH"] },
  { prefix: "gemini-4-hydrogen", name: "high-only", members: ["tiered-high"], expected: ["tiered-high", "tiered-high"], levels: ["HIGH", "HIGH"] },
  { prefix: "gemini-4-neon", name: "high-only", members: ["high"], expected: ["high", "high"], levels: ["HIGH", "HIGH"] },
  { prefix: "gemini-4-argon", name: "high-only", members: ["high"], expected: ["high", "high"], levels: ["HIGH", "HIGH"] },
  { prefix: "gemini-4-carbon", name: "high-only", members: ["high"], expected: ["high", "high"], levels: ["HIGH", "HIGH"] },
  { prefix: "gemini-3.8-flash", name: "low-only", members: ["low"], expected: ["low", "low"], levels: ["LOW", "LOW"] },
  { prefix: "gemini-3.8-flash", name: "tiered-only", members: ["tiered"], expected: ["tiered", "tiered"], levels: ["HIGH", "HIGH"] },
])("(roster boundary) routes $prefix and native levels to live aliases ($name)", async ({ prefix, members, expected, levels }) => {
  const { projected } = await loadExtension([{
    token: "hydrogen-fixture-token",
    accountId: "hydrogen",
    projectId: "hydrogen-project",
    roster: { models: Object.fromEntries(members.map((member) => [`${prefix}-${member}`, {
      ...fixtureRoster.models["gemini-4-argon-high"],
      model: member,
    }])) },
  }]);
  const model = projected.find(({ id }) => id === prefix);
  if (!model) throw new Error("Missing Hydrogen fixture model");
  const attempts: unknown[] = [];
  const fetcher: FetchImpl = async (_input, init) => {
    const wire = envelope.parse(await new Response(init?.body).json());
    attempts.push({ model: wire.model, modelEnum: wire.request.labels?.model_enum, generationConfig: wire.request.generationConfig });
    return okGeneration();
  };
  for (const reasoning of THINKING_EFFORTS.filter((effort) => effort === "high" || effort === "xhigh")) {
    const result = await generate(model, {
      apiKey: fixtureKey("hydrogen-fixture-token", "hydrogen-project"), reasoning,
      fetch: fixtureFetch({ tokens: ["hydrogen-fixture-token"], receive: fetcher }),
    });
    expect(result.stopReason).toBe("stop");
  }
  expect(attempts).toEqual(expected.map((member, index) => ({
    model: `${prefix}-${member}`,
    modelEnum: member,
    generationConfig: expect.objectContaining({ thinkingConfig: expect.objectContaining({ thinkingLevel: levels[index] }) }),
  })));
});

test("keeps shared-wire budget efforts when no separate tier route is required", async () => {
  const { projected } = await loadExtension();
  const model = projected.find(({ id }) => id === "claude-sonnet-4-6");
  expect(model?.thinking?.efforts).toEqual(THINKING_EFFORTS.filter((effort) =>
    effort === "minimal" || effort === "low" || effort === "medium" || effort === "high"));
});

test("restores the original fetch after overlapping extension lifetimes", async () => {
  const original = globalThis.fetch;
  const [first, second] = await Promise.all([loadExtension(), loadExtension()]);
  first.close();
  expect(globalThis.fetch).not.toBe(original);
  second.close();
  expect(globalThis.fetch).toBe(original);
});

test("leaves other provider requests on the original fetch implementation", async () => {
  const { close } = await loadExtension();
  const accept = Promise.withResolvers<string | null>();
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      accept.resolve(request.headers.get("accept"));
      return new Response("OK");
    },
  });
  try {
    expect(
      await (
        await fetch(new URL("/v1internal:streamGenerateContent", server.url.href).href, {
          headers: { "User-Agent": "other-provider" },
        })
      ).text(),
    ).toBe("OK");
    expect(await accept.promise).toBe("*/*");
  } finally {
    close();
    await server.stop(true);
  }
});
