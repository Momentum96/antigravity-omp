import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import antigravityExtension from "./index";
import { nativeAgentRequest, type ProtocolContext } from "./protocol";
import { envelope, json, nativeWireRequest } from "./wire";
import { rememberNativeModels } from "./native-models";
import { antigravityUserAgent } from "./auth";
import { fixtureFetch, loopbackJson } from "./extension-fixture";
import { API_ID, streamAntigravity } from "./stream";
import { antigravityFetch } from "./transport";
import { accountProfileKey, getInstallationIdentity, outboundWireUuid } from "./native-wire-identity";

afterEach(() => {
  unregisterOAuthProvider("google-antigravity");
});

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("keeps a child cascade and its parent private and stable when the hook runs twice", () => {
  const session = "01946071-a493-7ddf-868c-f90e127579bc";
  const parent = "df5cf718-cb40-4df4-882d-f6326ce44342";
  const trajectory = "cd1f7145-5919-44ad-84f8-6a95a3589f36";
  const context: ProtocolContext = {
    model: buildModel({
      provider: "google-antigravity", api: API_ID, id: "gemini-3.8-flash", name: "Flash",
      baseUrl: "https://daily-cloudcode-pa.googleapis.com", input: ["text"],
      contextWindow: 1_000_000, maxTokens: 65536, reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    sessionManager: { getSessionId: () => session, getBranch: () => [] },
  };
  const first = envelope.parse(nativeAgentRequest({
    project: "p", model: "gemini-3.8-flash", requestId: `agent/${session}/123/original/3`,
    request: {
      sessionId: session,
      labels: {
        cascade_id: session, root_cascade_id: parent,
        trajectory_id: trajectory, request_id: "original-2",
      },
    },
  }, context));
  const cascade = outboundWireUuid(session);
  const root = outboundWireUuid(parent);
  expect(cascade).toMatch(uuidV4);
  expect(root).toMatch(uuidV4);
  expect(root).not.toBe(cascade);
  expect(outboundWireUuid(session, "request")).not.toBe(cascade);
  expect(first.request.labels).toMatchObject({
    cascade_id: cascade, root_cascade_id: root, trajectory_id: trajectory, request_id: `${trajectory}-2`,
  });
  expect(first.requestId).toBe(`agent/${cascade}/123/${trajectory}/3`);
  expect(JSON.stringify(first)).not.toContain(session);
  expect(JSON.stringify(first)).not.toContain(parent);
  expect(nativeAgentRequest(structuredClone(first), context)).toEqual(first);
});

test("reloads private installation identities independently of credential refresh", () => {
  const directory = mkdtempSync(join(tmpdir(), "agy-identity-"));
  const previous = process.env.AGY_OMP_TELEMETRY_IDENTITY;
  const path = join(directory, "identity.json");
  try {
    process.env.AGY_OMP_TELEMETRY_IDENTITY = path;
    const email = "Example@invalid.test";
    const token = "test-access-token";
    const key = accountProfileKey({ email, token });
    const other = accountProfileKey({ token });
    const first = getInstallationIdentity(key);
    const second = getInstallationIdentity(other);
    const cascade = outboundWireUuid("example");
    for (const field of ["machineId", "installationId", "ideInstallationId"] as const) {
      expect(first[field]).toMatch(uuidV4);
      expect(second[field]).toMatch(uuidV4);
      expect(first[field]).not.toBe(second[field]);
    }
    process.env.AGY_OMP_TELEMETRY_IDENTITY = join(directory, "other.json");
    expect(outboundWireUuid("example")).not.toBe(cascade);
    process.env.AGY_OMP_TELEMETRY_IDENTITY = path;
    expect(outboundWireUuid("example")).toBe(cascade);
    expect(getInstallationIdentity(accountProfileKey({ email: email.toLowerCase(), token: "refreshed" }))).toEqual(first);
    expect(getInstallationIdentity(other)).toEqual(second);
    for (const name of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      const file = join(directory, name);
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o600);
      const stored = `${name} ${readFileSync(file, "utf8")}`.toLowerCase();
      expect(stored).not.toContain(email.toLowerCase());
      expect(stored).not.toContain(token);
    }
  } finally {
    if (previous === undefined) delete process.env.AGY_OMP_TELEMETRY_IDENTITY;
    else process.env.AGY_OMP_TELEMETRY_IDENTITY = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  { level: "HIGH", wireLevel: "HIGH", toolMode: "ANY", schemaType: "OBJECT" },
  { level: "EXTRA_HIGH", wireLevel: 5, toolMode: 2, schemaType: 6 },
  { level: "MAX", wireLevel: 6, toolMode: 2, schemaType: 6 },
  { level: "XHIGH", wireLevel: "XHIGH", toolMode: "ANY", schemaType: "OBJECT" },
])(
  "matches native global enum serialization for $level without rewriting function data",
  ({ level, wireLevel, toolMode, schemaType }) => {
    const model = buildModel({
      provider: "google-antigravity",
      api: API_ID,
      id: "gemini-3.8-flash",
      name: "Flash",
      reasoning: true,
      baseUrl: "https://daily-cloudcode-pa.googleapis.com",
      input: ["text"],
      contextWindow: 1_000_000,
      maxTokens: 65536,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const contents = [
      {
        role: "model",
        parts: [
          { functionCall: { name: "run", args: { type: "object", mode: "ANY", level: "MAX" } } },
        ],
      },
    ];
    const payload = {
      project: "project",
      model: "gemini-3.8-flash",
      requestId: "agent/random-id/123456789/trajectory-id/3",
      userAgent: "antigravity",
      userPromptId: "must-be-cleared",
      enabledCreditTypes: ["GOOGLE_ONE_AI"],
      request: {
        contents,
        sessionId: "-99",
        cacheControl: { mode: "EXPLICIT", ttl: "300s" },
        generationConfig: {
          temperature: 0.7,
          topP: 0.8,
          maxOutputTokens: 65536,
          responseModalities: ["AUDIO", "VIDEO"],
          thinkingConfig: { includeThoughts: true, thinkingLevel: level },
        },
        labels: {
          cascade_id: "random-id",
          root_cascade_id: "random-id",
          trajectory_id: "trajectory-id",
          request_id: "trajectory-id-1",
          last_step_index: "2",
          used_claude: "false",
          used_claude_conservative: "false",
          used_non_gemini_model: "false",
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: "run",
                cacheControl: { ttl: "300s" },
                parameters: {
                  type: "object",
                  properties: {
                    items: {
                      type: "array",
                      items: { type: "string", enum: ["HIGH", "MAX"] },
                    },
                  },
                },
              },
              { name: "read", parameters: { type: "object" } },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: "ANY" } },
      },
    };

    const wire = nativeWireRequest(
      envelope.parse(
        nativeAgentRequest(payload, {
          model,
          sessionManager: {
            getSessionId: () => "cascade-id",
            getBranch: () => [
              {
                type: "message",
                message: {
                  role: "assistant",
                  provider: "google-antigravity",
                  model: "claude-sonnet-5-5",
                },
              },
            ],
          },
        }),
      ),
      "typed",
    );

    const cascadeId = outboundWireUuid("cascade-id", "cascade");
    expect(wire).toMatchObject({
      requestType: "agent",
      requestId: `agent/${cascadeId}/123456789/trajectory-id/3`,
      request: {
        sessionId: "-3750763034362895579",
        cacheControl: { mode: typeof wireLevel === "number" ? 2 : "EXPLICIT", ttl: "300s" },
        labels: {
          cascade_id: cascadeId,
          root_cascade_id: cascadeId,
          trajectory_id: "trajectory-id",
          request_id: "trajectory-id-1",
          last_step_index: "2",
          used_claude: "true",
          used_claude_conservative: "true",
          used_non_gemini_model: "true",
        },
        generationConfig: { maxOutputTokens: 65536, thinkingConfig: { thinkingLevel: wireLevel } },
        toolConfig: { functionCallingConfig: { mode: toolMode } },
      },
    });
    expect(wire).not.toHaveProperty("userPromptId");
    expect(wire).not.toHaveProperty("enabledCreditTypes");
    expect(wire.request.generationConfig?.responseModalities).toEqual(
      typeof wireLevel === "number" ? [3, 4] : ["AUDIO", "VIDEO"],
    );
    expect(wire.request.generationConfig).not.toHaveProperty("temperature");
    expect(wire.request.generationConfig).not.toHaveProperty("topP");
    expect(wire.request.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "run",
            cacheControl: { ttl: "300s" },
            parameters: {
              type: schemaType,
              properties: {
                items: {
                  type: typeof schemaType === "number" ? 5 : "ARRAY",
                  items: {
                    type: typeof schemaType === "number" ? 1 : "STRING",
                    enum: ["HIGH", "MAX"],
                  },
                },
              },
            },
          },
        ],
      },
      { functionDeclarations: [{ name: "read", parameters: { type: schemaType } }] },
    ]);
    expect(wire.request.contents).toEqual(contents);
  },
);

test("leaves requests without an Antigravity chat model unchanged", () => {
  const payload = { project: "p", request: { contents: [] } };
  expect(
    nativeAgentRequest(payload, {
      model: undefined,
      sessionManager: { getSessionId: () => "unused", getBranch: () => [] },
    }),
  ).toBe(payload);
});

test.each([
  { toolSchema: "json" as const, level: "HIGH", type: "OBJECT" },
  { toolSchema: "json" as const, level: "MAX", type: 6 },
  { toolSchema: "typed" as const, level: "HIGH", type: "OBJECT" },
  { toolSchema: "typed" as const, level: "MAX", type: 6 },
])("matches current native $toolSchema schema format at $level", ({ toolSchema, level, type }) => {
  const payload = envelope.parse({
    project: "p", model: "m", requestId: "r",
    request: {
      sessionId: "s", labels: {},
      generationConfig: { thinkingConfig: { thinkingLevel: level } },
      tools: [{ functionDeclarations: [{
        name: "inspect",
        parameters: {
          type: "object", title: "Object title", nullable: true,
          propertyOrdering: ["value", 9, "", "value", "missing"],
          required: ["value", "value", "missing", 9],
          minProperties: 1.9, maxProperties: 1e30,
          minLength: -3, maxLength: 0.9,
          example: { required: ["data", "data"] },
          properties: {
            value: {
              type: "string",
              enum: ["x", 9, true, false, null, {}, [], 1e-7, -1e21, -0],
              default: null,
              items: { type: "string", title: "Nested", nullable: true },
            },
            missing: false,
          },
        },
      }] }],
    },
  });
  const before = structuredClone(payload);
  const wire = nativeWireRequest(payload, toolSchema);
  expect(wire.request.tools).toEqual([{ functionDeclarations: [{
    name: "inspect",
    ...(toolSchema === "json" ? {
      parametersJsonSchema: {
        type: "object", title: "Object title", nullable: true,
        propertyOrdering: ["value", 9, "", "value", "missing"],
        required: ["value", "missing", 9],
        minProperties: 1.9, maxProperties: 1e30,
        minLength: -3, maxLength: 0.9,
        example: { required: ["data", "data"] },
        properties: {
          value: {
            type: "string",
            enum: ["x", 9, true, false, null, {}, [], 1e-7, -1e21, -0],
            default: null,
            items: { type: "string", title: "Nested", nullable: true },
          },
          missing: false,
        },
      },
    } : {
      parameters: {
        type, title: "Object title", nullable: true,
        propertyOrdering: ["value", "", "value", "missing"],
        required: ["value"], minProperties: "1", maxProperties: "9223372036854775807",
        example: { required: ["data", "data"] },
        properties: {
          value: {
            type: typeof type === "number" ? 1 : "STRING",
            enum: ["x", "9", "true", "false", "0.0000001", "-1000000000000000000000", "-0"],
            default: null,
            items: {
              type: typeof type === "number" ? 1 : "STRING",
              title: "Nested", nullable: true,
            },
          },
        },
      },
    }),
  }] }]);
  expect(payload).toEqual(before);
});

test.each([
  { level: "HIGH", mode: "ANY" },
  { level: "EXTRA_HIGH", mode: 2 },
  { level: "MAX", mode: 2 },
  { level: "XHIGH", mode: "ANY" },
])("preserves raw JSON-schema values and selectively deduplicates required for $level", ({ level, mode }) => {
  const payload = envelope.parse({
    project: "p", model: "m", requestId: "r",
    request: {
      sessionId: "s", labels: {},
      generationConfig: { thinkingConfig: { thinkingLevel: level } },
      toolConfig: { functionCallingConfig: { mode: "ANY" } },
      tools: [{ functionDeclarations: [{
        name: "inspect",
        parameters: {
          type: ["object", "null"], additionalProperties: { required: ["a", "a"] },
          required: ["missing", "missing", 7, 7, null, null],
          properties: { branch: { required: ["p", "p"] } },
          $defs: { branch: { required: ["d", "d"] } },
          definitions: { branch: { required: ["e", "e"] } },
          anyOf: [{ required: ["a", "a"] }],
          oneOf: [{ required: ["o", "o"] }],
          allOf: [{ required: ["l", "l"] }],
          items: [{ required: ["i", "i"] }, { required: [] }],
          enum: [7, true, null, { mode: "ANY", type: "object" }],
          default: { required: ["data", "data"] },
          example: { required: ["data", "data"] },
          extension: { required: ["untouched", "untouched"] },
        },
      }] }],
    },
  });
  const before = structuredClone(payload);
  const wire = nativeWireRequest(payload, "json");
  expect(wire.request.toolConfig?.functionCallingConfig.mode).toBe(mode);
  expect(wire.request.tools).toEqual([{ functionDeclarations: [{
    name: "inspect",
    parametersJsonSchema: {
      type: ["object", "null"], additionalProperties: { required: ["a"] },
      required: ["missing", 7, 7, null, null],
      properties: { branch: { required: ["p"] } },
      $defs: { branch: { required: ["d"] } },
      definitions: { branch: { required: ["e"] } },
      anyOf: [{ required: ["a"] }], oneOf: [{ required: ["o"] }], allOf: [{ required: ["l"] }],
      items: [{ required: ["i"] }, { required: [] }],
      enum: [7, true, null, { mode: "ANY", type: "object" }],
      default: { required: ["data", "data"] },
      example: { required: ["data", "data"] },
      extension: { required: ["untouched", "untouched"] },
    },
  }] }]);
  expect(payload).toEqual(before);
});

test.each(["typed", "json"] as const)("matches decoded null/empty parameter and response schemas in %s mode", (toolSchema) => {
  const payload = envelope.parse({
    project: "p", model: "m", requestId: "r",
    request: {
      sessionId: "s", labels: {},
      tools: [{ functionDeclarations: [
        { name: "empty", parameters: {}, responseJsonSchema: {} },
        { name: "null", parameters: null, responseJsonSchema: null },
        { name: "false", parameters: {}, responseJsonSchema: false },
        { name: "zero", parameters: {}, responseJsonSchema: 0 },
        { name: "string", parameters: {}, responseJsonSchema: "" },
        { name: "array", parameters: {}, responseJsonSchema: [{ required: ["a", "a"] }] },
      ] }],
    },
  });
  const wire = nativeWireRequest(payload, toolSchema);
  const empty = toolSchema === "json" ? { parametersJsonSchema: {} } : { parameters: {} };
  expect(wire.request.tools).toEqual([
    { functionDeclarations: [{ name: "empty", ...empty }] },
    { functionDeclarations: [{ name: "null", ...(toolSchema === "typed" ? { parameters: {} } : {}), responseJsonSchema: null }] },
    { functionDeclarations: [{ name: "false", ...empty, responseJsonSchema: false }] },
    { functionDeclarations: [{ name: "zero", ...empty, responseJsonSchema: 0 }] },
    { functionDeclarations: [{ name: "string", ...empty, responseJsonSchema: "" }] },
    { functionDeclarations: [{ name: "array", ...empty, responseJsonSchema: [{ required: ["a"] }] }] },
  ]);
  const declarations = wire.request.tools?.flatMap((tool) => tool.functionDeclarations) ?? [];
  for (const declaration of declarations)
    expect(declaration).not.toHaveProperty(toolSchema === "json" ? "parameters" : "parametersJsonSchema");
});

test.each(["typed", "json"] as const)("rejects non-object parameter schemas in %s mode", (toolSchema) => {
  for (const parameters of [undefined, true, false, 0, "", []]) {
    const payload = envelope.parse({
      project: "p", model: "m", requestId: "r",
      request: { sessionId: "s", labels: {}, tools: [{ functionDeclarations: [{ name: "inspect", parameters }] }] },
    });
    const before = structuredClone(payload);
    expect(() => nativeWireRequest(payload, toolSchema)).toThrow("Native tool parameters must be an object or null");
    expect(payload).toEqual(before);
  }
});

test("preserves legal JSON member names without changing object prototypes", () => {
  const input = JSON.parse('{"__proto__":{"value":1},"constructor":false,"toString":null}');
  const parsed = json.parse(input);
  expect(JSON.stringify(parsed)).toBe(JSON.stringify(input));
  expect(Object.hasOwn(Object(parsed), "__proto__")).toBe(true);
  expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
});

test.each(["__proto__", "constructor", "toString"])("rejects inherited member names as native protobuf enums: %s", (mode) => {
  const payload = envelope.parse({
    project: "p", model: "m", requestId: "r",
    request: {
      sessionId: "s", labels: {},
      generationConfig: { thinkingConfig: { thinkingLevel: "MAX" } },
      toolConfig: { functionCallingConfig: { mode } },
    },
  });
  expect(() => nativeWireRequest(payload, "typed")).toThrow(`Unknown native protobuf enum: ${mode}`);
});

test("validates values behind every JSON member name", () => {
  const sparse: unknown[] = [];
  sparse.length = 1;
  for (const value of [undefined, () => {}, Symbol("value"), 1n, NaN, Infinity, new Date(), sparse]) {
    expect(json.safeParse(value).success).toBe(false);
    const input = Object.defineProperty({}, "__proto__", { value, enumerable: true });
    expect(json.safeParse(input).success).toBe(false);
  }
  const input = Object.assign(Object.create(null), JSON.parse('{"__proto__":{"value":[null,true,1,"x"]}}'));
  expect(JSON.stringify(json.parse(input))).toBe(JSON.stringify(input));
});

test("keeps schema definitions and references named __proto__ on the wire", () => {
  const schema = JSON.parse('{"type":"object","$defs":{"__proto__":{"type":"object","properties":{"v":{"type":"string"}},"required":["v","v"]}},"properties":{"__proto__":{"$ref":"#/$defs/__proto__"}},"required":["__proto__","__proto__"],"default":{"__proto__":{"v":"data","required":["data","data"]}}}');
  const expected = JSON.parse('{"type":"object","$defs":{"__proto__":{"type":"object","properties":{"v":{"type":"string"}},"required":["v"]}},"properties":{"__proto__":{"$ref":"#/$defs/__proto__"}},"required":["__proto__"],"default":{"__proto__":{"v":"data","required":["data","data"]}}}');
  const payload = envelope.parse({
    project: "p", model: "m", requestId: "r",
    request: { sessionId: "s", labels: {}, tools: [{
      functionDeclarations: [{ name: "inspect", parameters: schema, responseJsonSchema: schema }],
    }] },
  });
  const wire = nativeWireRequest(payload, "json");
  const declaration = wire.request.tools?.[0]?.functionDeclarations[0];
  expect(JSON.stringify(declaration?.parametersJsonSchema)).toBe(JSON.stringify(expected));
  expect(JSON.stringify(declaration?.responseJsonSchema)).toBe(JSON.stringify(expected));
  expect(JSON.stringify(schema)).toContain('"required":["v","v"]');
  expect(Object.getPrototypeOf(schema.$defs)).toBe(Object.prototype);
});

test("sends the audited native identity and agent envelope on an actual HTTP request", async () => {
  const originalGzipMinimum = process.env.AGY_GZIP_REQUEST_MIN_BYTES;
  try {
    delete process.env.AGY_GZIP_REQUEST_MIN_BYTES;
    let headers = new Headers();
    let body: unknown;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        headers = request.headers;
        body = await loopbackJson(request);
        return new Response(
          'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n',
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    let shutdown: unknown;
    try {
      let payloadHook: unknown;
      antigravityExtension({
        async setModel() {
          return true;
        },
        on(event, handler) {
          if (event === "before_provider_request") payloadHook = handler;
          if (event === "session_shutdown") shutdown = handler;
        },
        registerProvider(id, config) {
          registerOAuthProvider({ id, ...config.oauth });
        },
      });
      const model = buildModel({
        provider: "google-antigravity",
        api: API_ID,
        id: "gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        baseUrl: server.url.origin,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 65536,
      });
      const context: ProtocolContext = {
        model,
        sessionManager: { getSessionId: () => "http-session", getBranch: () => [] },
      };
      rememberNativeModels({ token: "local-test-token", projectId: "test-project" }, {
        models: {
          "gemini-3.8-flash": { model: "MODEL_PLACEHOLDER_M320", maxOutputTokens: 65536 },
        },
      }, model.baseUrl);
      const stream = streamAntigravity(
        model,
        { messages: [{ role: "user", content: "Reply OK", timestamp: 0 }] },
        {
          apiKey: JSON.stringify({ token: "local-test-token", projectId: "test-project" }),
          fetch: fixtureFetch({
            tokens: ["local-test-token"],
            baseUrl: server.url.origin,
            receive(input, init) {
              const direct = { ...init, proxy: false as const };
              return antigravityFetch(input, direct);
            },
          }),
          onPayload: (payload) => {
            if (typeof payloadHook !== "function") throw new Error("Missing provider request hook");
            return payloadHook({ payload }, context);
          },
        },
      );
      for await (const event of stream) {
        if (event.type === "error") throw new Error(event.error.errorMessage);
      }
      expect(headers.get("user-agent")).toBe(antigravityUserAgent());
      expect(headers.has("accept")).toBe(false);
      expect(headers.has("anthropic-beta")).toBe(false);
      expect(body).toMatchObject({
        requestType: "agent",
        request: {
          sessionId: "-3750763034362895579",
          labels: { cascade_id: outboundWireUuid("http-session", "cascade") },
          generationConfig: { maxOutputTokens: 65536, thinkingConfig: { thinkingBudget: 0 } },
        },
      });
    } finally {
      try {
        if (typeof shutdown === "function") shutdown({}, {
          model: undefined,
          abort() { throw new Error("Unexpected agent abort without a selected model"); },
        });
      } finally {
        await server.stop(true);
      }
    }
  } finally {
    if (originalGzipMinimum === undefined) delete process.env.AGY_GZIP_REQUEST_MIN_BYTES;
    else process.env.AGY_GZIP_REQUEST_MIN_BYTES = originalGzipMinimum;
  }
});
