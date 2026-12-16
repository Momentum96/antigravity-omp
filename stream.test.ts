import { expect, test } from "bun:test";
import {
  streamSimple,
  validateToolArguments,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context,
  type SimpleStreamOptions,
  type Tool,
} from "@oh-my-pi/pi-ai";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getSupportedEfforts, resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fixtureFetch, fixtureRoster, loadExtension, loopbackJson } from "./extension-fixture";
import { rememberNativeModels } from "./native-models";
import { API_ID } from "./stream";
import { toolContracts } from "./tool-contracts";
import { antigravityFetch } from "./transport";
import { envelope } from "./wire";

const geminiPresetTag = "AGY_MODEL_PRESET";
const nativeUnsignedSignature = "c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=";

const image = {
  type: "image" as const,
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHZkAAAAASUVORK5CYII=",
  url: "https://example.invalid/image.png",
};

function assistant(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    api: API_ID,
    provider: "google-antigravity",
    model: "gemini-3.8-flash",
    content,
    stopReason: "toolUse",
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function sse(parts: Record<string, unknown>[], finishReason: string | null = "STOP") {
  return `data: ${JSON.stringify({
    response: { candidates: [{ content: { role: "model", parts }, ...(finishReason === null ? {} : { finishReason }) }] },
  })}\n\n`;
}

async function capture(
  context: Context,
  options?: Omit<SimpleStreamOptions, "apiKey" | "fetch"> & { token?: string },
  details: Record<string, unknown> = {},
  modelId = "gemini-3.8-flash",
  response = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n',
  alias?: string,
) {
  const { projected, payloadHook } = await loadExtension();
  const source = projected.find((model) => model.id === modelId);
  if (!source) throw new Error("Missing fixture model");
  const row = {
    model: "MODEL_PLACEHOLDER_M320",
    apiProvider: 24,
    maxOutputTokens: 65536,
    supportsThinking: true,
    thinkingBudget: 1000,
    ...details,
  };
  let body: unknown;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1internal:fetchAvailableModels") return Response.json({ models: {} });
      if (url.pathname !== "/v1internal:streamGenerateContent" || url.search !== "?alt=sse")
        return new Response(null, { status: 404 });
      body = await loopbackJson(request);
      return new Response(response, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    const spec = toModelSpec(source);
    const { thinking: _thinking, ...plain } = spec;
    const model = buildModel({
      ...(alias ? { ...plain, id: alias, requestModelId: alias } : spec),
      baseUrl: server.url.origin,
    });
    const wireIds = [resolveWireModelId(model, undefined),
      ...getSupportedEfforts(model).map((effort) => resolveWireModelId(model, effort))];
    rememberNativeModels("Bearer local-test-token", {
      models: Object.fromEntries(wireIds.map((id) => [id, row])),
    }, model.baseUrl);
    const { token = "local-test-token", ...streamOptions } = options ?? {};
    const stream = streamSimple(model, context, {
      apiKey: JSON.stringify({ token, projectId: "test-project" }),
      fetch: fixtureFetch({ tokens: [token], baseUrl: model.baseUrl, receive: antigravityFetch }),
      ...streamOptions,
      onPayload: async (payload) => {
        if (typeof payloadHook !== "function") throw new Error("Missing provider hook");
        const hooked = await payloadHook(
          { payload },
          { model, sessionManager: { getSessionId: () => "session", getBranch: () => [] } },
        );
        return (await options?.onPayload?.(hooked, model)) ?? hooked;
      },
    });
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    return { body, events, result: await stream.result() };
  } finally {
    await server.stop(true);
  }
}

test("uses the selected account roster and preserves explicit total output limits", async () => {
  const reasoning = THINKING_EFFORTS.find((effort) => effort === "high");
  if (!reasoning) throw new Error("Missing high thinking effort");
  const { body, result } = await capture(
    { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] },
    { reasoning, maxTokens: 2048 },
    {
      model: "MODEL_PLACEHOLDER_M318",
      maxOutputTokens: 98765,
      thinkingBudget: -1,
      vertexModelId: "unused-vertex-id",
      chatModelName: "unexposed-override",
    },
  );
  expect(result.content).toContainEqual({ type: "text", text: "OK" });
  expect(body).toMatchObject({
    model: "gemini-3.8-flash-high",
    request: {
      labels: { model_enum: "MODEL_PLACEHOLDER_M318" },
      generationConfig: {
        maxOutputTokens: 2048,
        thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
      },
    },
  });
});

test.each([
  { name: "tiered-only", members: ["tiered-high", "tiered-xhigh"], wire: "tiered-xhigh", level: "XHIGH" },
  { name: "mixed", members: ["high", "tiered-high", "tiered-xhigh"], wire: "tiered-xhigh", level: "XHIGH" },
  { name: "high-only", members: ["tiered-high"], wire: "tiered-high", level: "HIGH" },
])("keeps the native level and live Hydrogen model in sync ($name)", async ({ members, wire, level }) => {
  const prefix = "gemini-4-hydrogen";
  const token = "hydrogen-request-fixture";
  const projectId = "hydrogen-project";
  const { projected } = await loadExtension([{
    token, projectId, accountId: "hydrogen",
    roster: { models: Object.fromEntries(members.map((member) => [`${prefix}-${member}`, {
      ...fixtureRoster.models["gemini-4-argon-high"],
      model: member,
    }])) },
  }]);
  const model = projected.find(({ id }) => id === prefix);
  if (!model) throw new Error("Missing Hydrogen fixture model");
  const reasoning = THINKING_EFFORTS.find((effort) => effort === "xhigh");
  if (!reasoning) throw new Error("Missing xhigh thinking effort");
  const requests: { url: string; body: RequestInit["body"] }[] = [];
  const stream = streamSimple(model, {
    messages: [{ role: "user", content: "Reply OK", timestamp: 0 }],
  }, {
    apiKey: JSON.stringify({ token, projectId }),
    reasoning,
    fetch: fixtureFetch({
      tokens: [token],
      async receive(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        requests.push({ url: url.href, body: init?.body });
        return new Response(sse([{ text: "OK" }]), { headers: { "content-type": "text/event-stream" } });
      },
    }),
  });
  expect(await stream.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "OK" }] });
  expect(requests.map(({ url }) => url)).toEqual([`${model.baseUrl}/v1internal:streamGenerateContent?alt=sse`]);
  expect(await new Response(requests[0]?.body).json()).toEqual(expect.objectContaining({
    model: `${prefix}-${wire}`,
    request: expect.objectContaining({
      labels: expect.objectContaining({ model_enum: wire }),
      generationConfig: expect.objectContaining({
        thinkingConfig: { includeThoughts: true, thinkingLevel: level },
      }),
    }),
  }));
});

test.each([
  { choice: "none" as const, mode: "NONE" },
  { choice: "auto" as const, mode: "VALIDATED" },
  { choice: "required" as const, mode: "ANY" },
])("retains explicit $choice even without tool declarations", async ({ choice, mode }) => {
  const { body, result } = await capture(
    { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }], tools: [] },
    { toolChoice: choice },
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toMatchObject({
    request: { toolConfig: { functionCallingConfig: { mode } } },
  });
  expect(body).not.toHaveProperty("request.tools");
  expect(body).toHaveProperty("request.contents", [
    { role: "user", parts: [{ text: "Reply OK" }] },
  ]);
});

const providerCases: {
  modelId: string;
  apiProvider: string | number;
  modelProvider?: string | number;
  mode: 1 | 5;
}[] = [
  { modelId: "hydrogen", apiProvider: 0, mode: 5 },
  { modelId: "neon", apiProvider: "API_PROVIDER_INTERNAL", modelProvider: "MODEL_PROVIDER_ANTIGRAVITY", mode: 5 },
  { modelId: "neon", apiProvider: 24, modelProvider: "MODEL_PROVIDER_OPENAI", mode: 1 },
  { modelId: "neon", apiProvider: 24, modelProvider: 4, mode: 5 },
  { modelId: "neon", apiProvider: 24, modelProvider: 777, mode: 1 },
  { modelId: "neon", apiProvider: 24, mode: 5 },
  { modelId: "carbon", apiProvider: "API_PROVIDER_GOOGLE_GEMINI", mode: 5 },
  { modelId: "carbon", apiProvider: 777, mode: 1 },
  { modelId: "gemini-4-argon", apiProvider: 3, mode: 5 },
  { modelId: "gemini-4-argon", apiProvider: "API_PROVIDER_GOOGLE_VERTEX", mode: 5 },
  { modelId: "gemini-4-argon", apiProvider: 24, mode: 5 },
  { modelId: "gemini-4-argon", apiProvider: "API_PROVIDER_GOOGLE_GEMINI", mode: 5 },
  { modelId: "gemini-4-argon", apiProvider: 30, mode: 5 },
  { modelId: "gemini-4-argon", apiProvider: "API_PROVIDER_GOOGLE_EVERGREEN", mode: 5 },
  { modelId: "gemini-4-argon", apiProvider: 0, mode: 5 },
  { modelId: "hydrogen", apiProvider: 26, mode: 1 },
  { modelId: "claude-sonnet-5-5", apiProvider: "API_PROVIDER_ANTHROPIC_VERTEX", mode: 1 },
  { modelId: "gpt-oss-120b", apiProvider: 31, mode: 1 },
  { modelId: "gpt-oss-120b", apiProvider: "API_PROVIDER_OPENAI_VERTEX", mode: 1 },
  { modelId: "gpt-oss-120b", apiProvider: 32, mode: 1 },
  { modelId: "gpt-oss-120b", apiProvider: "API_PROVIDER_OPENAI_RESPONSES_VERTEX", mode: 1 },
  // Exact native InferAPIProviderFromModelName rules: a recognized family in the
  // outgoing model id selects the provider before the roster's generic API enum.
  { modelId: "claude-sonnet-5-5", apiProvider: 0, mode: 1 },
  { modelId: "folder/fable-test", apiProvider: 24, mode: 1 },
  { modelId: "folder/opus-test", apiProvider: 3, mode: 1 },
  { modelId: "folder/sonnet-test", apiProvider: 24, mode: 1 },
  { modelId: "folder/haiku-test", apiProvider: 30, mode: 1 },
  { modelId: "anthropic/custom", apiProvider: 0, mode: 1 },
  { modelId: "folder/anthropic/custom", apiProvider: 0, mode: 1 },
  { modelId: "folder/gpt-test", apiProvider: 0, mode: 1 },
  { modelId: "folder/o1-test", apiProvider: 0, mode: 1 },
  { modelId: "folder/o3-test", apiProvider: 0, mode: 1 },
  { modelId: "folder/o4-test", apiProvider: 0, mode: 1 },
  { modelId: "folder/glm-test", apiProvider: 0, mode: 1 },
  { modelId: "folder/kimi-test", apiProvider: 0, mode: 1 },
  { modelId: "openai/custom", apiProvider: 0, mode: 1 },
  { modelId: "folder/openai/custom", apiProvider: 0, mode: 1 },
  { modelId: "preclaudepost", apiProvider: 0, mode: 1 },
  { modelId: "  FOLDER/CLAUDE-TEST  ", apiProvider: 0, mode: 1 },
  { modelId: "fable", apiProvider: 0, mode: 5 },
];

test.each(providerCases)("sends auto mode $mode from roster providers $apiProvider/$modelProvider ($modelId) with typed output", async ({ modelId, apiProvider, modelProvider, mode }) => {
  const { body, result } = await capture(
    {
      messages: [{ role: "user", content: "Reply OK", timestamp: 0 }],
      tools: [{
        name: "inspect",
        description: "Inspect",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      }],
    },
    { toolChoice: "auto" },
    { apiProvider, modelProvider, thinkingLevel: 5 },
    "gemini-3.8-flash",
    undefined,
    modelId,
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("model", modelId);
  expect(body).toHaveProperty("request.toolConfig.functionCallingConfig.mode", mode);
  expect(body).toHaveProperty("request.tools", [{
    functionDeclarations: [{
      name: "inspect",
      description: "Inspect",
      parameters: { type: 6, properties: { path: { type: 1 } } },
    }],
  }]);
});

test.each(providerCases)("sends typed schemas for ApiProvider $apiProvider and ModelProvider $modelProvider ($modelId)", async ({ modelId, apiProvider, modelProvider }) => {
  const query = { type: "string", enum: ["auto", 7, false, null], nullable: true };
  const fallback = { name: "fallback", required: ["data", "data"] };
  const namedMode = {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name", "name"],
  };
  const mode = { anyOf: [namedMode, { type: ["string", "null"] }], default: fallback };
  const parameters = {
    type: "object",
    title: "Inspect options",
    example: { query: "auto" },
    propertyOrdering: ["query", "mode"],
    minProperties: 1,
    maxProperties: 2,
    additionalProperties: false,
    required: ["query", "query", "missing"],
    properties: { query, mode },
  };
  const { body, result } = await capture(
    {
      messages: [{ role: "user", content: "Inspect", timestamp: 0 }],
      tools: [{ name: "inspect", description: "Inspect", parameters }],
    },
    undefined,
    { apiProvider, modelProvider },
    "gemini-3.8-flash",
    undefined,
    modelId,
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("model", modelId);
  const schemaFields = {
    parameters: {
      type: "OBJECT",
      title: "Inspect options",
      example: { query: "auto" },
      propertyOrdering: ["query", "mode"],
      minProperties: "1",
      maxProperties: "2",
      required: ["query"],
      properties: {
        query: { type: "STRING", enum: ["auto", "7", "false"], nullable: true },
        mode: { default: fallback },
      },
    },
  };
  expect(body).toHaveProperty("request.tools", [
    { functionDeclarations: [{ name: "inspect", description: "Inspect", ...schemaFields }] },
  ]);
});

test("does not borrow a different account's native metadata", async () => {
  const { body, result } = await capture(
    { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] },
    { token: "another-account-token" },
  );
  expect(body).toBeUndefined();
  expect(result.stopReason).toBe("error");
  expect(result.errorMessage).toContain("This Antigravity account does not advertise gemini-3.8-flash.");
});

test("preserves Gemini schemas as native typed parameters without inherited CCA combiner or nullable rewriting", async () => {
  const { body, result } = await capture(
    {
      messages: [{ role: "user", content: "Inspect", timestamp: 0 }],
      tools: [
        {
          name: "inspect",
          description: "",
          parameters: {
            type: "object",
            title: "Preserved title",
            additionalProperties: false,
            required: ["choice", "free", "nonexistent"],
            properties: {
              choice: {
                anyOf: [{ type: "string" }, { type: "null" }],
                nullable: true,
                default: null,
              },
              free: {},
              value: {
                type: "string",
                enum: ["x", 9],
                minLength: 3.8,
                maxLength: 0,
                default: "",
              },
            },
          },
        },
      ],
    },
    undefined,
    { thinkingLevel: 5 },
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("request.tools", [
    {
      functionDeclarations: [
        {
          name: "inspect",
          parameters: {
            type: 6,
            title: "Preserved title",
            required: ["choice", "free"],
            properties: {
              choice: { nullable: true, default: null },
              free: {},
              value: { type: 1, enum: ["x", "9"], minLength: "3", default: "" },
            },
          },
        },
      ],
    },
  ]);
});

test("preserves own __proto__ keys in Gemini tool schemas and call arguments", async () => {
  const parameters = {
    type: "object",
    properties: { ["__proto__"]: { type: "string" } },
    required: ["__proto__"],
  };
  const args = { ["__proto__"]: "own application value" };
  const { body, result } = await capture({
    tools: [{ name: "inspect", description: "Inspect", parameters }],
    messages: [assistant([{ type: "toolCall", name: "inspect", id: "previous", arguments: args }])],
  }, undefined, {}, "gemini-3.8-flash", sse([{ functionCall: { id: "next", name: "inspect", args } }]));

  expect(body).toHaveProperty("request.tools", [{
    functionDeclarations: [{
      name: "inspect",
      description: "Inspect",
      parameters: {
        type: "OBJECT",
        properties: { ["__proto__"]: { type: "STRING" } },
        required: ["__proto__"],
      },
    }],
  }]);
  const payload = envelope.parse(body);
  expect(JSON.stringify(payload.request.contents)).toContain(`"args":${JSON.stringify(args)}`);
  expect(result.stopReason).toBe("toolUse");
  expect(JSON.stringify(result.content)).toContain(`"arguments":${JSON.stringify(args)}`);
});

test.each([
  { apiProvider: 0, role: "model" },
  { apiProvider: 777, role: "model" },
  { apiProvider: 24, role: "model" },
  { apiProvider: 26, role: "user" },
  { apiProvider: 0, alias: "claude-native-selector", role: "user" },
  { apiProvider: 0, alias: "folder/gpt-native-selector", role: "model" },
  { apiProvider: 777, alias: "claude-native-selector", role: "model" },
])("preserves call signatures and native result roles for ApiProvider $apiProvider ($alias)", async ({ apiProvider, role, alias }) => {
  const { body, result } = await capture(
    {
      messages: [
        { role: "user", content: " \n", timestamp: 0 },
        assistant([
          { type: "thinking", thinking: " Plan ", thinkingSignature: "c2ln" },
          {
            type: "toolCall",
            id: "call/one",
            name: "inspect",
            arguments: { type: "object" },
            thoughtSignature: "Y2FsbA==",
          },
          { type: "toolCall", id: "call/two", name: "read", arguments: {} },
        ]),
        {
          role: "toolResult",
          toolCallId: "call/one",
          toolName: "outdated-name",
          content: [image],
          details: { output: { kind: "display-only metadata" } },
          isError: false,
          timestamp: 0,
        },
        {
          role: "toolResult",
          toolCallId: "call/two",
          toolName: "read",
          content: [{ type: "text", text: "" }],
          isError: true,
          timestamp: 0,
        },
      ],
    },
    undefined,
    { apiProvider },
    "gemini-3.8-flash",
    undefined,
    alias,
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("request.systemInstruction", { role: "user", parts: [{ text: "" }] });
  expect(body).toHaveProperty("request.contents", [
    { role: "user", parts: [{ text: " \n" }] },
    {
      role: "model",
      parts: [
        { text: " Plan ", thought: true },
        {
          functionCall: { id: "call/one", name: "inspect", args: { type: "object" } },
          thoughtSignature: "Y2FsbA==",
        },
        { functionCall: { id: "call/two", name: "read", args: {} } },
      ],
    },
    {
      role,
      parts: [
        {
          functionResponse: {
            id: "call/one",
            name: "inspect",
            response: { output: "" },
            parts: [{ inlineData: { mimeType: image.mimeType, data: image.data } }],
          },
        },
        { functionResponse: { id: "call/two", name: "read", response: { error: "" } } },
      ],
    },
  ]);
});

test.each([
  { apiProvider: 24, modelId: "gemini-4-argon" },
  { apiProvider: "API_PROVIDER_OPENAI_RESPONSES_VERTEX", modelId: "gpt-oss-120b" },
])("attaches $modelId message signatures to replayed text even when the host call precedes it", async ({ apiProvider, modelId }) => {
  const { body, result } = await capture(
    {
      messages: [
        assistant([
          { type: "thinking", thinking: "Plan", thinkingSignature: "c2ln" },
          {
            type: "toolCall",
            id: "one",
            name: "inspect",
            arguments: {},
            thoughtSignature: "Y2FsbA==",
          },
          { type: "text", text: "Checking" },
        ]),
        {
          role: "toolResult",
          toolCallId: "one",
          toolName: "inspect",
          content: [{ type: "text", text: "Done" }],
          isError: false,
          timestamp: 0,
        },
        assistant([
          { type: "thinking", thinking: "Check again", thinkingSignature: "c2ln" },
          { type: "toolCall", id: "two", name: "inspect", arguments: {} },
        ]),
      ],
    },
    undefined,
    { apiProvider },
    "gemini-3.8-flash",
    undefined,
    modelId,
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("model", modelId);
  expect(body).toHaveProperty("request.contents", [
    {
      role: "model",
      parts: [
        { text: "Plan", thought: true },
        { text: "Checking", thoughtSignature: "c2ln" },
        {
          functionCall: { id: "one", name: "inspect", args: {} },
          thoughtSignature: "Y2FsbA==",
        },
      ],
    },
    {
      role: "model",
      parts: [{ functionResponse: { id: "one", name: "inspect", response: { output: "Done" } } }],
    },
    {
      role: "model",
      parts: [
        { text: "Check again", thought: true },
        { functionCall: { id: "two", name: "inspect", args: {} }, thoughtSignature: "c2ln" },
      ],
    },
  ]);
});

test.each([
  { apiProvider: 24, unsignedSignature: nativeUnsignedSignature },
  { apiProvider: 26, unsignedSignature: undefined },
])("drops unsigned thought replay and marks only the first unsigned call for Gemini ($apiProvider)", async ({ apiProvider, unsignedSignature }) => {
  const { body, result } = await capture({
    messages: [
      assistant([
        { type: "thinking", thinking: "private plan" },
        { type: "text", text: "done" },
        { type: "toolCall", id: "call", name: "read", arguments: {} },
        { type: "toolCall", id: "second", name: "inspect", arguments: {} },
      ]),
      assistant([{ type: "text", text: "No tool call" }]),
    ],
  }, undefined, { apiProvider });
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("request.contents", [
    {
      role: "model",
      parts: [
        { text: "done" },
        { functionCall: { id: "call", name: "read", args: {} }, ...(unsignedSignature ? { thoughtSignature: unsignedSignature } : {}) },
        { functionCall: { id: "second", name: "inspect", args: {} } },
      ],
    },
    { role: "model", parts: [{ text: "No tool call" }] },
  ]);
});

test("retains unsigned thought replay when the roster enables circulation", async () => {
  const { body, result } = await capture(
    { messages: [assistant([{ type: "thinking", thinking: " Plan " }])] },
    undefined,
    { supportsThoughtCirculation: true, supportsThinking: false },
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("request.contents", [
    { role: "model", parts: [{ text: " Plan ", thought: true }] },
  ]);
  expect(body).toHaveProperty("request.generationConfig.thinkingConfig", { includeThoughts: false, thinkingBudget: 0 });
});

test("rejects an invalid encoded thought signature before generation", async () => {
  const { body, result } = await capture({
    messages: [assistant([{ type: "text", text: "done", textSignature: "not base64" }])],
  });
  expect(body).toBeUndefined();
  expect(result.errorMessage).toContain("Invalid base64 Antigravity thought signature");
});

test.each(["\n", "\r\n"])("changes only the host identity in the outgoing system prompt (%j)", async (newline) => {
  const identity = ["⁂ Role", "You are omp's trusted coding assistant."].join(newline);
  const retained = [
    "Follow all permission and sandbox checks.",
    "Use omp --version and ~/.omp; package @oh-my-pi/pi-ai.",
    "The omp-native workflow and OMP-native tool contracts remain in force.",
    'Quoted example: "You are omp\'s trusted coding assistant."',
  ].join(newline);
  const context: Context = {
    systemPrompt: [identity, retained],
    messages: [{ role: "user", content: identity, timestamp: 0 }],
    tools: [{ name: "inspect", description: identity, parameters: { type: "object" } }],
  };
  const before = structuredClone(context);
  const { body, result } = await capture(context);
  expect(result.stopReason).toBe("stop");
  const scrubbed = retained
    .replaceAll("omp --version", "antigravity --version")
    .replaceAll("~/.omp", "~/.antigravity")
    .replaceAll("omp-native", "antigravity-native")
    .replaceAll("OMP-native", "Antigravity-native")
    .replaceAll("omp's", "antigravity's");
  expect(body).toMatchObject({
    request: {
      systemInstruction: {
        role: "user",
        parts: [{ text: `${identity.replace("omp's", "Antigravity's")}\n\n${scrubbed}` }],
      },
      contents: [{ role: "user", parts: [{ text: identity }] }],
      tools: [{ functionDeclarations: [{ name: "inspect", description: identity }] }],
    },
  });
  expect(context).toEqual(before);
  const wire = envelope.parse(body);
  expect(JSON.stringify(wire.request.systemInstruction)).not.toMatch(/\bomp\b/i);
});

test("brands the final extension-rewritten prompt without changing hook-owned data", async () => {
  const systemInstruction = {
    role: "user",
    parts: [
      { text: "⁂ Role\nYou are omp's trusted coding assistant.", metadata: "keep" },
      { text: "Host role, execution rules and omp commands must remain unchanged." },
    ],
    marker: "keep",
  };
  const before = structuredClone(systemInstruction);
  const { body, result } = await capture(
    { systemPrompt: ["Original context"], messages: [{ role: "user", content: "Inspect", timestamp: 0 }] },
    {
      onPayload: async (payload) => {
        await Promise.resolve();
        const value = payload as { request: Record<string, unknown> };
        return { ...value, request: { ...value.request, systemInstruction } };
      },
    },
  );
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("request.systemInstruction", {
    ...systemInstruction,
    parts: [
      { text: "⁂ Role\nYou are Antigravity's trusted coding assistant.", metadata: "keep" },
      { text: "Host role, execution rules and antigravity commands must remain unchanged." },
    ],
  });
  expect(systemInstruction).toEqual(before);
  const outgoingInstruction = (body as { request: { systemInstruction: unknown } }).request.systemInstruction;
  expect(JSON.stringify(outgoingInstruction)).not.toMatch(/\bomp\b/i);
});

test.each([
  { modelId: "gemini-3.8-flash", inline: false, profile: "default" },
  { modelId: "gemini-3.8-flash", inline: true, profile: "agy" },
  { modelId: "claude-sonnet-5-5", inline: false, profile: "superkit" },
  { modelId: "gpt-oss-120b", inline: false, profile: "default" },
])(
  "prepends the agy identity while preserving host context for $modelId with a $profile prompt",
  async ({ modelId, inline, profile }) => {
    const hostRole = "You are omp's trusted coding assistant.";
    const marker = `<${geminiPresetTag}>`;
    const endMarker = `</${geminiPresetTag}>`;
    const existingBody = "Already rendered by a host extension.";
    const otherBody = "Model-specific Claude instructions.";
    const delegated = "\n\n## Delegated execution\n\nFollow the child's read-only limits.";
    const role =
      profile === "agy"
        ? `${marker}\n${existingBody}\n${endMarker}`
        : profile === "superkit"
          ? `<omp-model-preset>\n${otherBody}${delegated}\n</omp-model-preset>`
          : `${hostRole}\n\n# Engineering\nKeep project conventions.`;
    const inventory = inline
      ? "## functions\n\nnamespace functions {\n\n// Untranslated shell description\ntype bash = ();\n\n} // namespace functions"
      : "# Tool Inventory\nread, bash, stale_tool";
    const projectRule = "<generic-rules>\n# Tool Inventory\nExample from a project rule.\n</generic-rules>";
    const host = [
      role,
      `⁂ Runtime\n${projectRule}\n\n# Internal URLs\nUse xd:// for mounted tools.`,
      inventory,
      "# xd:// Tool Devices\nUse the host permission policy.",
      "⁂ Tool Policy\nKeep tool restrictions.",
      "⁂ Workflow\nVerify the result.",
    ].join("\n\n");
    const assignment = "Read-only assignment: do not edit.";
    const shellDescription = "Run a shell command with the current session policy.";
    const reasoning = THINKING_EFFORTS.find((effort) => effort === "high");
    if (!reasoning) throw new Error("Missing high thinking effort");
    const read = toolContracts.find(({ hostName }) => hostName === "read")?.declaration;
    if (!read) throw new Error("Missing native read declaration");
    const { body, result } = await capture(
      {
        systemPrompt: [host, assignment],
        messages: [{ role: "user", content: "Show the tools", timestamp: 0 }],
        tools: [
          { name: "read", description: "Read paths including xd://", parameters: { type: "object" } },
          { name: "bash", description: "Untranslated shell description", parameters: { type: "object" } },
          { name: "stale_tool", description: "This tool is removed by the hook.", parameters: { type: "object" } },
        ],
      },
      {
        reasoning,
        onPayload: (payload) => {
          const wire = envelope.parse(payload);
          return {
            ...wire,
            request: {
              ...wire.request,
              tools: wire.request.tools?.flatMap(({ functionDeclarations }) =>
                functionDeclarations.flatMap((tool) =>
                  tool.name === "stale_tool"
                    ? []
                    : [
                        {
                          functionDeclarations: [
                            tool.name === "run_command"
                              ? { ...tool, description: shellDescription }
                              : tool,
                          ],
                        },
                      ],
                ),
              ),
            },
          };
        },
      },
      {},
      modelId,
    );
    expect(result).toMatchObject({ stopReason: "stop" });
    const wire = envelope.parse(body);
    const declarations = wire.request.tools?.flatMap(({ functionDeclarations }) =>
      functionDeclarations.map(({ name, description }) => [name, description]),
    );
    expect(declarations).toEqual([
      [read.name, read.description],
      ["read", "Read paths including xd://"],
      ["run_command", shellDescription],
    ]);
    const { parts: [{ text }] } = z
      .object({ role: z.literal("user"), parts: z.tuple([z.object({ text: z.string() })]) })
      .parse(wire.request.systemInstruction);
    expect(text).toStartWith("<identity>\n");
    expect(text).toContain("</identity>\n\n");
    expect(text).toContain(assignment);
    expect(text).toContain(projectRule);
    expect(text).toContain("⁂ Tool Policy\nKeep tool restrictions.");
    expect(text).toContain("# xd:// Tool Devices\nUse the host permission policy.");
    if (profile === "default") {
      expect(text).not.toContain("You are omp's trusted coding assistant.");
      expect(text).toContain("# Engineering");
    }
    if (profile === "agy") expect(text).toContain(existingBody);
    if (profile === "superkit") expect(text).toContain(otherBody);
    expect(text).not.toMatch(/\bomp\b/i);
    expect(text).not.toContain("stale_tool");
    expect(text).not.toContain("Untranslated shell description");
  },
);

test.each([".", " running on Gemini 4 Argon."])("preserves preset roles, markers and policy while replacing OMP references (%s)", async (suffix) => {
  const prompt = [
    "<omp-model-preset>",
    `You are omp, a coding agent${suffix} Keep the user's intended goal.`,
    "## OMP todo updates",
    "Never make a todo-only turn.",
    "## OMP shell execution",
    "Preserve OMP shell state, permissions and task lifecycles.",
    "</omp-model-preset>",
    "Specialist role: researcher. Do not edit files.",
    "Run omp --version; preserve ~/.omp and @oh-my-pi/pi-ai.",
  ].join("\n");
  const { body, result } = await capture({
    systemPrompt: [prompt],
    messages: [{ role: "user", content: prompt, timestamp: 0 }],
  });
  expect(result.stopReason).toBe("stop");
  const scrubbed = prompt
    .replace("You are omp,", "You are Antigravity,")
    .replace("## OMP todo updates", "## Antigravity todo updates")
    .replace("## OMP shell execution", "## Antigravity shell execution")
    .replaceAll("<omp-model-preset>", "<antigravity-model-preset>")
    .replaceAll("</omp-model-preset>", "</antigravity-model-preset>")
    .replace("Preserve OMP shell", "Preserve Antigravity shell")
    .replace("Run omp --version; preserve ~/.omp", "Run antigravity --version; preserve ~/.antigravity");
  expect(body).toHaveProperty("request.systemInstruction.parts", [{ text: scrubbed }]);
  expect(body).toHaveProperty("request.contents", [{ role: "user", parts: [{ text: prompt }] }]);
  expect(scrubbed).not.toMatch(/\bomp\b/i);
});

test("keeps declarations, history, paired results and choice consistent across aliases", async () => {
  const originals = [
    "read", "bash", "eval", "todo", "write", "edit", "task", "web_search", "ask", "apply_patch", "inspect", "mcp__server__read",
  ];
  const native = [
    "read_file", "run_command", "run_workflow", "update_steps", "write_file", "edit_file", "invoke_subagent", "search_web", "ask_question", "apply_patch", "inspect", "mcp__server__read",
  ];
  const historical = [
    "read", "run_command", "run_workflow", "update_steps", "write", "edit_file", "invoke_subagent", "search_web", "ask_question", "apply_patch", "inspect", "mcp__server__read",
  ];
  const args = { name: "read", text: "bash read_file", nested: { tool: "write" } };
  const context: Context = {
    systemPrompt: ["Use read and bash; keep read_file as literal text."],
    tools: originals.map((name) => ({
      name,
      description: "read bash write are unchanged description text",
      parameters: { type: "object" as const, properties: { read: { type: "string" as const } } },
    })),
    messages: [
      { role: "user", content: "read write_file", timestamp: 0 },
      assistant(originals.map((name, index) => ({
        type: "toolCall" as const,
        id: `call/${index}`,
        name,
        arguments: args,
        thoughtSignature: "Y2FsbA==",
      }))),
      ...originals.map((name, index) => ({
        role: "toolResult" as const,
        toolCallId: `call/${index}`,
        toolName: `not-the-call-name-${name}`,
        content: [{ type: "text" as const, text: "read bash read_file" }],
        isError: false,
        timestamp: 0,
      })),
    ],
  };
  const before = structuredClone(context);
  const { body, result } = await capture(context, { toolChoice: { type: "function", function: { name: "read" } } });
  expect(result.stopReason).toBe("stop");
  expect(body).toMatchObject({
    request: {
      systemInstruction: { role: "user", parts: [{ text: context.systemPrompt?.join("\n\n") }] },
      tools: originals.flatMap((name, index) => {
        const host = {
          name: historical[index],
          description: "read bash write are unchanged description text",
          parameters: { type: "OBJECT", properties: { read: { type: "STRING" } } },
        };
        if (name !== "read" && name !== "write") return [{ functionDeclarations: [host] }];
        return [
          {
            functionDeclarations: [{
              name: native[index],
              description: expect.any(String),
              parameters: { ...host.parameters, properties: expect.any(Object) },
            }],
          },
          { functionDeclarations: [host] },
        ];
      }),
      contents: [
        { role: "user", parts: [{ text: "read write_file" }] },
        { role: "model", parts: historical.map((name, index) => ({
          functionCall: { id: `call/${index}`, name, args },
          thoughtSignature: "Y2FsbA==",
        })) },
        { role: "model", parts: historical.map((name, index) => ({
          functionResponse: { id: `call/${index}`, name, response: { output: "read bash read_file" } },
        })) },
      ],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read_file", "read"] } },
    },
  });
  expect(context).toEqual(before);
});

test.each([
  { original: "read", native: "read_file" },
  { original: "bash", native: "run_command" },
  { original: "eval", native: "run_workflow" },
  { original: "todo", native: "update_steps" },
  { original: "write", native: "write_file" },
  { original: "edit", native: "edit_file" },
  { original: "task", native: "invoke_subagent" },
  { original: "web_search", native: "search_web" },
  { original: "ask", native: "ask_question" },
  { original: "apply_patch", native: "edit_file" },
])("restores $native to $original in every partial, toolcall end and final result", async ({ original, native }) => {
  const others = original === "eval"
    ? { language: "js", code: 'print("eval run_workflow");', title: "Run code", timeout: 30, reset: false }
    : original === "todo"
      ? { op: "done", task: "Keep todo update_steps literal", phase: "Verify" }
      : { path: "read_file", nested: { name: native }, lines: [1, 2] };
  const nativeArgs =
    original === "read"
      ? { Path: "notes.txt" }
      : original === "write"
        ? { Path: "notes.txt", Content: "text", Overwrite: true }
        : others;
  const args =
    original === "read"
      ? { path: "notes.txt:raw" }
      : original === "write"
        ? { path: "notes.txt", content: "text" }
        : others;
  const call = {
    type: "toolCall" as const,
    id: "native/call-id",
    name: original,
    arguments: args,
    thoughtSignature: "Y2FsbA==",
    ...(original === "read" ? { antigravityReadPath: "notes.txt:raw" } : {}),
  };
  const context: Context = {
    messages: [{ role: "user", content: "Inspect", timestamp: 0 }],
    tools: [{ name: original, description: "Host tool", parameters: { type: "object" } }],
  };
  const before = structuredClone(context);
  const { body, events, result } = await capture(context, undefined, {}, "gemini-3.8-flash", sse([
    { functionCall: { id: call.id, name: native, args: nativeArgs }, thoughtSignature: call.thoughtSignature },
    { text: "read_file remains literal text" },
  ]));
  const declaredNames = original === "read" || original === "write" ? [native, original] : [native];
  expect(body).toMatchObject({
    request: { tools: declaredNames.map((name) => ({ functionDeclarations: [{ name }] })) },
  });
  expect(result.stopReason).toBe("toolUse");
  expect(result.content).toEqual([call, { type: "text", text: "read_file remains literal text" }]);
  expect(events.map((event) => event.type)).toContain("toolcall_start");
  expect(events.map((event) => event.type)).toContain("toolcall_delta");
  expect(events.map((event) => event.type)).toContain("toolcall_end");
  expect(events.at(-1)).toMatchObject({ type: "done", message: { content: result.content } });
  for (const event of events) {
    const message = "partial" in event ? event.partial : event.type === "done" ? event.message : event.error;
    for (const block of message.content) {
      if (block.type === "toolCall") expect(block).toEqual(call);
    }
    if (event.type === "toolcall_delta") expect(event.delta).toBe(JSON.stringify(args));
    if (event.type === "toolcall_end") expect(event.toolCall).toEqual(call);
  }
  expect(context).toEqual(before);

  if (original === "read") {
    const replay: Context = {
      ...context,
      messages: [
        ...context.messages,
        result,
        { role: "toolResult", toolCallId: call.id, toolName: original, content: [{ type: "text", text: "read_file output" }], isError: false, timestamp: 0 },
      ],
    };
    const replayBefore = structuredClone(replay);
    const second = await capture(replay);
    expect(second.result.stopReason).toBe("stop");
    expect(second.body).toMatchObject({ request: { contents: [
      { role: "user", parts: [{ text: "Inspect" }] },
      { role: "model", parts: [
        { text: "read_file remains literal text" },
        { functionCall: { id: call.id, name: native, args: nativeArgs }, thoughtSignature: call.thoughtSignature },
      ] },
      { role: "model", parts: [{ functionResponse: { id: call.id, name: native, response: { output: "read_file output" } } }] },
    ] } });
    expect(replay).toEqual(replayBefore);
  }
});

test("removes OMP tokens from the host skills catalog and restores skill URI aliases", async () => {
  const prompt = [
    "You are omp's trusted coding assistant.",
    "## OMP todo updates",
    "<available_skills>",
    "- omp-storage-prune: Audit or reclaim OMP disk space.",
    "- agy-dynamic-client-identity: Maintain the Antigravity OMP adapter.",
    "</available_skills>",
    "Run omp --version in ~/.omp.",
  ].join("\n");
  const { body, result } = await capture(
    {
      systemPrompt: [prompt],
      messages: [{ role: "user", content: "Inspect", timestamp: 0 }],
    },
    undefined,
    {},
    "gemini-3.8-flash",
    sse([{
      functionCall: {
        id: "skill/call",
        name: "read",
        args: { path: "skill://antigravity-storage-prune" },
      },
    }]),
  );
  const wire = envelope.parse(body);
  const instruction = z.object({ parts: z.array(z.object({ text: z.string() })) })
    .parse(wire.request.systemInstruction).parts.map(({ text }) => text).join("\n");
  expect(instruction).not.toMatch(/\bomp\b/i);
  expect(instruction).toContain("antigravity-storage-prune");
  expect(instruction).toContain("Audit or reclaim Antigravity disk space.");
  expect(instruction).toContain("Maintain the Antigravity Antigravity adapter.");
  expect(instruction).toContain("Run antigravity --version in ~/.antigravity.");
  expect(result.content).toEqual([{
    type: "toolCall",
    id: "skill/call",
    name: "read",
    arguments: { path: "skill://omp-storage-prune" },
  }]);
});

test.each([
  { choice: { type: "function" as const, name: "read" }, original: "read", native: "read" },
  { choice: { type: "function" as const, function: { name: "web_search" } }, original: "web_search", native: "search_web" },
  { choice: { type: "tool" as const, name: "ask" }, original: "ask", native: "ask_question" },
  { choice: { type: "function" as const, name: "eval" }, original: "eval", native: "run_workflow" },
  { choice: { type: "function" as const, name: "todo" }, original: "todo", native: "update_steps" },
])("derives a reversible mapping from an explicit choice alone: $original", async ({ choice, original, native }) => {
  const { body, result } = await capture(
    { messages: [{ role: "user", content: "Inspect", timestamp: 0 }] },
    { toolChoice: choice },
    {},
    "gemini-3.8-flash",
    sse([{ functionCall: { id: "choice/call", name: native, args: {} } }]),
  );
  expect(body).not.toHaveProperty("request.tools");
  expect(body).toMatchObject({ request: { toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [native] } } } });
  expect(result.content).toEqual([{ type: "toolCall", id: "choice/call", name: original, arguments: {} }]);
});

test("keeps host read history and does not activate an undeclared native route", async () => {
  const { body, result } = await capture(
    {
      messages: [
        assistant([{ type: "toolCall", id: "old/read", name: "read", arguments: { path: "before" } }]),
        { role: "toolResult", toolCallId: "old/read", toolName: "stale-name", content: [{ type: "text", text: "before" }], isError: false, timestamp: 0 },
      ],
    },
    undefined,
    {},
    "gemini-3.8-flash",
    sse([{ functionCall: { id: "new/read", name: "read_file", args: { Path: "after" } } }]),
  );
  expect(body).not.toHaveProperty("request.tools");
  expect(body).toMatchObject({ request: { contents: [
    { role: "model", parts: [{ functionCall: { id: "old/read", name: "read", args: { path: "before" } } }] },
    { role: "model", parts: [{ functionResponse: { id: "old/read", name: "read", response: { output: "before" } } }] },
  ] } });
  expect(result.content).toEqual([{ type: "toolCall", id: "new/read", name: "read_file", arguments: { Path: "after" } }]);
});

test.each([
  { extra: "encoding", properties: { encoding: { type: "string" } }, expected: ["path", "encoding"] },
  { extra: "i", properties: {}, expected: ["path"] },
])("does not advertise a native route that cannot supply required $extra", async ({ extra, properties, expected }) => {
  const { body } = await capture({
    tools: [{
      name: "read",
      description: "Host read with extra requirements",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, ...properties },
        required: ["path", extra],
      },
    }],
    messages: [],
  });
  expect(body).toMatchObject({
    request: {
      tools: [{
        functionDeclarations: [{
          name: "read",
          parameters: { required: expected },
        }],
      }],
    },
  });
});

test("assembles streaming tool arguments before native route translation", async () => {
  const call = {
    type: "toolCall" as const,
    id: "native/read/streamed",
    name: "read",
    arguments: { path: "notes.txt:raw:2-3" },
    antigravityReadPath: "notes.txt:raw:2-3",
    thoughtSignature: "Y2FsbA==",
  };
  const { events, result } = await capture({
    messages: [{ role: "user", content: "Read notes", timestamp: 0 }],
    tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
  }, undefined, {}, "gemini-3.8-flash", sse([
    { text: "Reading" },
    {
      thoughtSignature: call.thoughtSignature,
      functionCall: {
        id: call.id,
        name: "read_file",
        partialArgs: [{ jsonPath: "$.Path", stringValue: "notes", willContinue: true }],
        willContinue: true,
      },
    },
  ], null) + sse([
    {
      functionCall: {
        id: call.id,
        name: "read_file",
        partialArgs: [
          { jsonPath: "$.Path", stringValue: ".txt" },
          { jsonPath: "$.StartLine", numberValue: 2 },
          { jsonPath: "$.EndLine", numberValue: 3 },
        ],
        willContinue: false,
      },
    },
    { functionCall: { id: "separate", name: "inspect", args: { value: "unchanged" } } },
  ]));

  expect(result.stopReason).toBe("toolUse");
  expect(result.content).toEqual([
    { type: "text", text: "Reading" },
    call,
    { type: "toolCall", id: "separate", name: "inspect", arguments: { value: "unchanged" } },
  ]);
  const toolEvents = events.filter((event) => "contentIndex" in event && event.contentIndex === 1);
  expect(toolEvents.map((event) => event.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end"]);
  expect(toolEvents[1]).toMatchObject({ delta: JSON.stringify(call.arguments) });
  expect(toolEvents[2]).toMatchObject({ toolCall: call });
});

test("assembles anonymous streaming tool arguments with nested paths and empty closing frames", async () => {
  const { result } = await capture({ messages: [] }, undefined, {}, "gemini-3.8-flash", sse([
    { functionCall: { name: "inspect", willContinue: true } },
    { functionCall: { name: "standalone", args: { tag: "ordinary" } } },
  ], null) + sse([
    {
      functionCall: {
        partialArgs: [
          { jsonPath: "$.rows[1].missing", nullValue: null },
          { jsonPath: '$.rows[0]["first-name"]', stringValue: "A", willContinue: true },
          { jsonPath: "$.rows[0].enabled", boolValue: false },
          { jsonPath: "$.rows[0].count", numberValue: 0 },
          { jsonPath: "$.rows[1]['text.with.dots']", stringValue: "" },
        ],
        willContinue: true,
      },
    },
  ], null) + sse([
    { functionCall: { partialArgs: [{ jsonPath: "$.rows[0]['first-name']" }], willContinue: true } },
  ], null) + sse([{ functionCall: {} }]));

  expect(result.stopReason).toBe("toolUse");
  expect(result.content).toEqual([
    { type: "toolCall", id: expect.any(String), name: "standalone", arguments: { tag: "ordinary" } },
    {
      type: "toolCall",
      id: expect.any(String),
      name: "inspect",
      arguments: { rows: [{ "first-name": "A", enabled: false, count: 0 }, { missing: null, "text.with.dots": "" }] },
    },
  ]);
});

test("keeps interleaved streaming tool arguments separate by call ID", async () => {
  const { result } = await capture({ messages: [] }, undefined, {}, "gemini-3.8-flash", sse([
    { functionCall: { id: "one", name: "inspect", willContinue: true, partialArgs: [{ jsonPath: "$.value", stringValue: "A", willContinue: true }] } },
    { functionCall: { id: "two", name: "inspect", willContinue: true, partialArgs: [{ jsonPath: "$.value", stringValue: "B", willContinue: true }] } },
  ], null) + sse([
    { functionCall: { id: "one", partialArgs: [{ jsonPath: "$.value", stringValue: "1" }] } },
    { functionCall: { id: "two", partialArgs: [{ jsonPath: "$.value", stringValue: "2" }] } },
  ]));

  expect(result.stopReason).toBe("toolUse");
  expect(result.content).toEqual([
    { type: "toolCall", id: "one", name: "inspect", arguments: { value: "A1" } },
    { type: "toolCall", id: "two", name: "inspect", arguments: { value: "B2" } },
  ]);
});

test.each([
  { name: "an unsafe object path", partialArgs: [{ jsonPath: "$.constructor.prototype.flag", boolValue: true }] },
  { name: "an unsafe quoted path", partialArgs: [{ jsonPath: '$["\\u005f_proto__"].flag', boolValue: true }] },
  { name: "a non-singular JSONPath", partialArgs: [{ jsonPath: "$.rows[*]", numberValue: 1 }] },
  { name: "a sparse array", partialArgs: [{ jsonPath: "$.rows[4294967294]", numberValue: 1 }] },
  { name: "an unfinished string", partialArgs: [{ jsonPath: "$.value", stringValue: "a", willContinue: true }] },
  { name: "an unfinished call", partialArgs: [{ jsonPath: "$.value", numberValue: 1 }], willContinue: true },
])("rejects streaming tool arguments with $name without emitting a tool call", async ({ partialArgs, willContinue }) => {
  const { events, result } = await capture({ messages: [] }, undefined, {}, "gemini-3.8-flash", sse([
    { functionCall: { id: "invalid", name: "inspect", partialArgs, willContinue } },
  ]));

  expect(result.stopReason).toBe("error");
  expect(result.content).toEqual([]);
  expect(events.filter((event) => event.type === "toolcall_end")).toEqual([]);
});

test("keeps native aliases, custom and MCP tools distinct in both directions", async () => {
  const originals = ["read", "read_file", "bash", "run_command", "eval", "run_workflow", "todo", "update_steps", "edit", "edit_file", "apply_patch", "inspect", "mcp__server__read"];
  const { body, events, result } = await capture(
    {
      tools: originals.map((name) => ({ name, description: "", parameters: { type: "object" as const } })),
      messages: [assistant(originals.map((name, index) => ({ type: "toolCall" as const, id: `old/${index}`, name, arguments: {} })))],
    },
    { toolChoice: { type: "function", name: "read" } },
    {},
    "gemini-3.8-flash",
    sse(originals.map((name, index) => ({ functionCall: { id: `new/${index}`, name, args: { name } } }))),
  );
  expect(body).toMatchObject({ request: {
    tools: originals.map((name) => ({ functionDeclarations: [{ name }] })),
    contents: [{ role: "model", parts: originals.map((name, index) => ({ functionCall: { id: `old/${index}`, name, args: {} } })) }],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["read"] } },
  } });
  expect(result.content).toEqual(originals.map((name, index) => ({ type: "toolCall" as const, id: `new/${index}`, name, arguments: { name } })));
  for (const event of events) {
    if (event.type === "toolcall_end") expect(originals[event.contentIndex]).toBe(event.toolCall.name);
  }
});

test.each(["history", "choice"] as const)("reserves alias identities present only in %s", async (source) => {
  const { body, result } = await capture(
    {
      tools: [{ name: "read", description: "", parameters: { type: "object" } }],
      messages: source === "history"
        ? [assistant([{ type: "toolCall", id: "old/native", name: "read_file", arguments: {} }])]
        : [{ role: "user", content: "Inspect", timestamp: 0 }],
    },
    source === "choice" ? { toolChoice: { type: "function", name: "read_file" } } : undefined,
    {},
    "gemini-3.8-flash",
    sse([{ functionCall: { id: "new/native", name: "read_file", args: {} } }]),
  );
  expect(body).toMatchObject({ request: { tools: [{ functionDeclarations: [{ name: "read" }] }] } });
  expect(result.content).toEqual([{ type: "toolCall", id: "new/native", name: "read_file", arguments: {} }]);
});

test("does not alias apply_patch when edit appears only in history", async () => {
  const { body, result } = await capture(
    {
      tools: [{ name: "apply_patch", description: "", parameters: { type: "object" } }],
      messages: [assistant([{ type: "toolCall", id: "old/edit", name: "edit", arguments: {} }])],
    },
    { toolChoice: { type: "function", name: "apply_patch" } },
    {},
    "gemini-3.8-flash",
    sse([{ functionCall: { id: "new/patch", name: "apply_patch", args: {} } }]),
  );
  expect(body).toMatchObject({ request: {
    tools: [{ functionDeclarations: [{ name: "apply_patch" }] }],
    contents: [{ role: "model", parts: [{ functionCall: { id: "old/edit", name: "edit_file", args: {} } }] }],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["apply_patch"] } },
  } });
  expect(result.content).toEqual([{ type: "toolCall", id: "new/patch", name: "apply_patch", arguments: {} }]);
});

test.each([
  { original: "read", native: "read_file" },
  { original: "eval", native: "run_workflow" },
  { original: "todo", native: "update_steps" },
])("restores $original in error events and error results", async ({ original, native }) => {
  const args = original === "eval"
    ? { language: "py", code: 'print("eval run_workflow")' }
    : original === "todo"
      ? { op: "init", items: ["Keep todo update_steps literal"] }
      : { path: "read_file:raw" };
  const nativeArgs = original === "read" ? { Path: "read_file" } : args;
  const call = {
    type: "toolCall" as const,
    id: "failed/call",
    name: original,
    arguments: args,
    thoughtSignature: "Y2FsbA==",
    ...(original === "read" ? { antigravityReadPath: "read_file:raw" } : {}),
  };
  const { events, result } = await capture(
    { tools: [{ name: original, description: "", parameters: { type: "object" } }], messages: [{ role: "user", content: "Inspect", timestamp: 0 }] },
    undefined,
    {},
    "gemini-3.8-flash",
    sse([{ functionCall: { id: call.id, name: native, args: nativeArgs }, thoughtSignature: call.thoughtSignature }], "SAFETY"),
  );
  expect(result.stopReason).toBe("error");
  expect(result.content).toEqual([call]);
  expect(events.at(-1)).toMatchObject({ type: "error", error: { content: [call] } });
  for (const event of events) {
    if ("partial" in event) {
      for (const block of event.partial.content) {
        if (block.type === "toolCall") expect(block).toEqual(call);
      }
    }
    if (event.type === "toolcall_end") expect(event.toolCall).toEqual(call);
  }
});

test("declares and round-trips native read ranges with OMP intent metadata", async () => {
  const intent = "Reading selected lines";
  const nativeArgs = { Path: "notes.txt", StartLine: 2, EndLine: 3, i: intent };
  const context: Context = {
    tools: [{
      name: "read",
      description: "Host read",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, i: { type: "string", description: "Concise intent" } },
        required: ["path", "i"],
      },
    }],
    messages: [{ role: "user", content: "Read", timestamp: 0 }],
  };
  const { body, events, result } = await capture(
    context,
    undefined,
    {},
    "gemini-3.8-flash",
    sse([{ functionCall: { id: "native/read", name: "read_file", args: nativeArgs } }]),
  );
  expect(body).toMatchObject({
    request: {
      tools: [
        {
          functionDeclarations: [
            {
              name: "read_file",
              parameters: {
                type: "OBJECT",
                properties: {
                  Path: { type: "STRING", pattern: "^[\\p{L}\\p{M}\\p{N}_. /-]+$" },
                  StartLine: { type: "INTEGER", minimum: 1, maximum: 9007199254740991 },
                  EndLine: { type: "INTEGER", minimum: 1, maximum: 9007199254740991 },
                  i: { type: "STRING", description: "Concise intent" },
                },
                required: ["Path", "i"],
              },
            },
          ],
        },
        { functionDeclarations: [{ name: "read", parameters: { required: ["path", "i"] } }] },
      ],
    },
  });
  const call = {
    type: "toolCall" as const,
    id: "native/read",
    name: "read",
    arguments: { path: "notes.txt:raw:2-3", i: intent },
    antigravityReadPath: "notes.txt:raw:2-3",
  };
  expect(result.stopReason).toBe("toolUse");
  expect(result.content).toEqual([call]);
  expect(events.find((event) => event.type === "toolcall_delta")).toMatchObject({
    delta: JSON.stringify(call.arguments),
  });
  expect(events.find((event) => event.type === "toolcall_end")).toMatchObject({ toolCall: call });

  const replay: Context = {
    ...context,
    messages: [
      ...context.messages,
      result,
      {
        role: "toolResult",
        toolCallId: call.id,
        toolName: "read",
        content: [{ type: "text", text: "inside" }],
        isError: false,
        timestamp: 0,
      },
    ],
  };
  const second = await capture(replay);
  expect(second.result.stopReason).toBe("stop");
  expect(second.body).toMatchObject({
    request: {
      contents: [
        { role: "user", parts: [{ text: "Read" }] },
        { role: "model", parts: [{ functionCall: { id: call.id, name: "read_file", args: nativeArgs } }] },
        {
          role: "model",
          parts: [{ functionResponse: { id: call.id, name: "read_file", response: { output: "inside" } } }],
        },
      ],
    },
  });
});

const writeTool = {
  name: "write",
  description: "Write a local file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
} satisfies Tool;

test.each(["Executes mounted devices with xd://<tool> and writes local:// scratch.", ""])(
  "keeps the OMP write route when no local write capability is advertised (%s)",
  async (description) => {
    const args = { path: "xd://fixture", content: "{}" };
    const { body, result } = await capture(
      { tools: [{ ...writeTool, description }], messages: [] },
      { toolChoice: { type: "function", name: "write" } },
      {},
      "gemini-3.8-flash",
      sse([{ functionCall: { id: "device", name: "write", args } }]),
    );
    expect(body).toMatchObject({
      request: {
        tools: [{ functionDeclarations: [{ name: "write", parameters: { required: ["path", "content"] } }] }],
        toolConfig: { functionCallingConfig: { allowedFunctionNames: ["write"] } },
      },
    });
    expect(result.content).toEqual([{ type: "toolCall", id: "device", name: "write", arguments: args }]);
  },
);

test("rejects invalid native writes before host execution without losing valid sibling calls", async () => {
  const { result } = await capture(
    { tools: [writeTool], messages: [] },
    undefined,
    {},
    "gemini-3.8-flash",
    sse([
      { functionCall: { id: "invalid", name: "write_file", args: { Path: "invalid.txt", Content: "", Overwrite: false } } },
      { functionCall: { id: "valid", name: "write_file", args: { Path: "valid.txt", Content: "", Overwrite: true } } },
    ]),
  );
  expect(result.stopReason).toBe("toolUse");
  const [invalid, valid] = result.content;
  if (invalid?.type !== "toolCall" || valid?.type !== "toolCall") throw new Error("Expected both calls");
  expect(invalid).toMatchObject({ id: "invalid", name: "write" });
  expect(() => validateToolArguments(writeTool, invalid)).toThrow("Invalid write_file arguments");
  expect(validateToolArguments(writeTool, valid)).toEqual({ path: "valid.txt", content: "" });
});

test("passes a non-directory read path to OMP without failing the stream", async () => {
  const { result } = await capture(
    {
      tools: [{ name: "read", description: "Host read", parameters: { type: "object" } }],
      messages: [],
    },
    { cwd: import.meta.dir },
    {},
    "gemini-3.8-flash",
    sse([{ functionCall: { id: "not-dir", name: "read_file", args: { Path: "package.json/file" } } }]),
  );
  expect(result.stopReason).toBe("toolUse");
  const call = {
    type: "toolCall" as const,
    id: "not-dir",
    name: "read",
    arguments: { path: "package.json/file:raw" },
    antigravityReadPath: "package.json/file:raw",
  };
  expect(result.content).toEqual([call]);
});

const searchTools = [
  { name: "grep", description: "Host grep", parameters: { type: "object" } },
  { name: "glob", description: "Host glob", parameters: { type: "object" } },
] satisfies Tool[];

test.each(["workspace", "workspace (fixture)"])(
  "checks canonical search targets without disabling native search in %s",
  async (workspace) => {
    const dir = await mkdtemp(join(tmpdir(), "agy-search-"));
    try {
      const cwd = join(dir, workspace);
      const inside = join(cwd, "inside");
      const outside = join(dir, "outside");
      await Promise.all([mkdir(inside, { recursive: true }), mkdir(outside)]);
      await Promise.all([
        symlink(inside, join(cwd, "internal")),
        symlink(outside, join(cwd, "external")),
      ]);
      const canonicalInside = await realpath(inside);
      const needsRelativePath = workspace.includes("(");
      const grepArgs = { Query: "a.b", MatchPerLine: true, IsRegex: false };
      const { body, result } = await capture(
        { tools: searchTools, messages: [] },
        { cwd },
        {},
        "gemini-3.8-flash",
        sse([
          { functionCall: { id: "grep/inside", name: "grep_search", args: { SearchPath: "internal", ...grepArgs } } },
          { functionCall: { id: "grep/outside", name: "grep_search", args: { SearchPath: "external", ...grepArgs } } },
          { functionCall: { id: "glob/outside", name: "find_by_name", args: { SearchDirectory: "external", Pattern: "*.txt" } } },
          {
            functionCall: {
              id: "glob/inside",
              name: "find_by_name",
              args: { SearchDirectory: needsRelativePath ? "." : canonicalInside, Pattern: "*.txt" },
            },
          },
        ]),
      );
      expect(body).toMatchObject({
        request: {
          tools: [
            { functionDeclarations: [{ name: "grep_search", parameters: { properties: { SearchPath: { type: "STRING" } } } }] },
            { functionDeclarations: [{ name: "grep" }] },
            { functionDeclarations: [{ name: "find_by_name", parameters: { properties: { SearchDirectory: { type: "STRING" } } } }] },
            { functionDeclarations: [{ name: "glob" }] },
          ],
        },
      });
      expect(result.stopReason).toBe("toolUse");
      const [valid, rejectedGrep, rejectedGlob, validGlob] = result.content;
      expect(valid).toEqual({
        type: "toolCall",
        id: "grep/inside",
        name: "grep",
        arguments: { path: needsRelativePath ? "inside" : canonicalInside, pattern: "a\\.b" },
      });
      for (const [call, tool] of [[rejectedGrep, searchTools[0]], [rejectedGlob, searchTools[1]]] as const) {
        if (call?.type !== "toolCall" || !tool) throw new Error("Expected rejected search call");
        expect(() => validateToolArguments(tool, call)).toThrow("inside the workspace");
      }
      expect(validGlob).toEqual({
        type: "toolCall",
        id: "glob/inside",
        name: "glob",
        arguments: {
          path: join(needsRelativePath ? "." : canonicalInside, "**", "*.[tT][xX][tT]"),
          limit: 50,
          gitignore: true,
          hidden: false,
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("replays only equivalent native searches and pairs both routes with their original results", async () => {
  const outside = join(import.meta.dir, "..");
  const outsideGrep = { path: outside, pattern: "word", case: true };
  const outsideGlob = { path: join(outside, "**", "Readme.md"), limit: 50, gitignore: true, hidden: false };
  const cases = [
    {
      host: "grep", args: { path: ".", pattern: "word.*", case: true },
      wire: "grep", wireArgs: { path: ".", pattern: "word.*", case: true },
    },
    {
      host: "grep", args: { path: ".", pattern: "word\\.\\*", case: true },
      wire: "grep_search",
      wireArgs: { SearchPath: ".", Query: "word.*", MatchPerLine: true, IsRegex: false, CaseInsensitive: false },
    },
    {
      host: "glob", args: { path: "./**/[aB].txt", limit: 50, gitignore: true, hidden: false },
      wire: "glob", wireArgs: { path: "./**/[aB].txt", limit: 50, gitignore: true, hidden: false },
    },
    {
      host: "glob", args: { path: "./**/Readme.md", limit: 50, gitignore: true, hidden: false },
      wire: "find_by_name", wireArgs: { SearchDirectory: ".", Pattern: "Readme.md" },
    },
    {
      host: "glob", args: { path: "./**/docs/**/*.txt", limit: 50, gitignore: true, hidden: false },
      wire: "glob", wireArgs: { path: "./**/docs/**/*.txt", limit: 50, gitignore: true, hidden: false },
    },
    { host: "grep", args: outsideGrep, wire: "grep", wireArgs: outsideGrep },
    { host: "glob", args: outsideGlob, wire: "glob", wireArgs: outsideGlob },
  ];
  const { body, result } = await capture({
    tools: searchTools,
    messages: [
      assistant(cases.map(({ host, args }, i) => ({
        type: "toolCall", id: `search/${i}`, name: host, arguments: args,
      }))),
      ...cases.map(({ host }, i) => ({
        role: "toolResult" as const,
        toolCallId: `search/${i}`,
        toolName: host,
        content: [{ type: "text" as const, text: `result/${i}` }],
        isError: false,
        timestamp: 0,
      })),
    ],
  }, { cwd: import.meta.dir });
  expect(result.stopReason).toBe("stop");
  expect(body).toHaveProperty("request.contents", [
    {
      role: "model",
      parts: cases.map(({ wire, wireArgs }, i) => ({
        functionCall: { id: `search/${i}`, name: wire, args: wireArgs },
        ...(i === 0 ? { thoughtSignature: nativeUnsignedSignature } : {}),
      })),
    },
    {
      role: "model",
      parts: cases.map(({ wire }, i) => ({
        functionResponse: { id: `search/${i}`, name: wire, response: { output: `result/${i}` } },
      })),
    },
  ]);
});

test.each([true, false])("keeps literal read history regardless of whether the file still exists (%s)", async (exists) => {
  const cwd = await mkdtemp(join(tmpdir(), "agy-read-"));
  try {
    const path = "notes.txt:raw";
    const text = "literal filename";
    await Bun.write(join(cwd, path), text);
    if (!exists) await rm(join(cwd, path));
    const { body } = await capture(
      {
        tools: [{ name: "read", description: "Host read", parameters: { type: "object" } }],
        messages: [
          assistant([{ type: "toolCall", id: "literal", name: "read", arguments: { path } }]),
          {
            role: "toolResult", toolCallId: "literal", toolName: "read",
            content: [{ type: "text", text }], isError: false, timestamp: 0,
          },
        ],
      },
      { cwd },
    );
    expect(body).toHaveProperty("request.contents", [
      { role: "model", parts: [{
        functionCall: { id: "literal", name: "read", args: { path } },
        thoughtSignature: nativeUnsignedSignature,
      }] },
      {
        role: "model",
        parts: [{ functionResponse: { id: "literal", name: "read", response: { output: text } } }],
      },
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.each([
  {
    host: "grep",
    native: "grep_search",
    nativeArgs: { SearchPath: ".", Query: "needle", MatchPerLine: true, IsRegex: false },
    expectedArgs: (cwd: string) => ({ path: cwd, pattern: "needle" }),
  },
  {
    host: "glob",
    native: "find_by_name",
    nativeArgs: { SearchDirectory: ".", Pattern: "*.txt" },
    expectedArgs: (cwd: string) => ({
      path: join(cwd, "**", "*.[tT][xX][tT]"),
      limit: 50,
      gitignore: true,
      hidden: false,
    }),
  },
])("routes explicit $host choice through native $native and restores its tool call", async ({
  host, native, nativeArgs, expectedArgs,
}) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "agy-choice-")));
  try {
    const { body, result } = await capture(
      {
        tools: [{ name: host, description: `Host ${host}`, parameters: { type: "object" } }],
        messages: [{ role: "user", content: "Search", timestamp: 0 }],
      },
      { cwd, toolChoice: { type: "function", name: host } },
      {},
      "gemini-3.8-flash",
      sse([{ functionCall: { id: "choice/search", name: native, args: nativeArgs } }]),
    );
    expect(body).toMatchObject({
      request: {
        tools: [
          { functionDeclarations: [{ name: native }] },
          { functionDeclarations: [{ name: host }] },
        ],
        toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [native, host] } },
      },
    });
    expect(result.content).toEqual([{
      type: "toolCall",
      id: "choice/search",
      name: host,
      arguments: expectedArgs(cwd),
    }]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("replays paired host write history as native write_file", async () => {
  const { body, result } = await capture({
    tools: [{
      name: "write",
      description: "Write local files",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    }],
    messages: [
      assistant([{ type: "toolCall", id: "write/one", name: "write", arguments: { path: "notes.txt", content: "hello" } }]),
      {
        role: "toolResult",
        toolCallId: "write/one",
        toolName: "write",
        content: [{ type: "text", text: "written" }],
        isError: false,
        timestamp: 0,
      },
    ],
  });
  expect(result.stopReason).toBe("stop");
  expect(body).toMatchObject({
    request: {
      tools: [
        { functionDeclarations: [{ name: "write_file" }] },
        { functionDeclarations: [{ name: "write" }] },
      ],
      contents: [
        {
          role: "model",
          parts: [{ functionCall: {
            id: "write/one",
            name: "write_file",
            args: { Path: "notes.txt", Content: "hello", Overwrite: true },
          } }],
        },
        {
          role: "model",
          parts: [{ functionResponse: {
            id: "write/one",
            name: "write_file",
            response: { output: "written" },
          } }],
        },
      ],
    },
  });
});
