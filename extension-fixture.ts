import { expect, onTestFinished } from "bun:test";
import { gunzipSync } from "node:zlib";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { CCPA_ENDPOINT, PROVIDER_ID } from "./auth";
import antigravityExtension from "./index";

type Registration = Parameters<Parameters<typeof antigravityExtension>[0]["registerProvider"]>[1];
const cleanups = new Set<() => void>();
let inheritedGzipMinimum: string | undefined;
let discoveryDone = Promise.resolve();

function closeExtensions() {
  const failures: unknown[] = [];
  for (const cleanup of [...cleanups].reverse()) {
    try { cleanup(); } catch (error) { failures.push(error); }
  }
  unregisterOAuthProvider(PROVIDER_ID);
  unregisterCustomApis("antigravity-extension-test");
  if (failures.length) throw new AggregateError(failures, "Extension shutdown failed");
}

export async function loopbackJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-encoding") !== "gzip") return request.json();
  return JSON.parse(gunzipSync(await request.arrayBuffer()).toString());
}

export function bytes(value: unknown) {
  if (!(value instanceof Uint8Array)) throw new TypeError("Expected binary protobuf data");
  return value;
}

// Clearcut uses varints and length-delimited fields, including repeated event messages.
export function protobuf(value: unknown) {
  const body = bytes(value);
  const fields = new Map<number, (bigint | Uint8Array)[]>();
  let offset = 0;
  function readVarint() {
    let result = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      const byte = body[offset++];
      if (byte === undefined) throw new RangeError("Truncated varint");
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
    }
    throw new RangeError("Oversized varint");
  }
  while (offset < body.length) {
    const key = readVarint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    const values = fields.get(field) ?? [];
    if (wire === 0) values.push(readVarint());
    else if (wire === 2) {
      const length = Number(readVarint());
      if (length > body.length - offset) throw new RangeError("Truncated protobuf field");
      values.push(body.subarray(offset, offset + length));
      offset += length;
    } else throw new TypeError(`Unexpected wire type ${wire}`);
    fields.set(field, values);
  }
  function one(field: number) {
    const values = fields.get(field);
    if (values?.length !== 1) throw new TypeError(`Expected one value for protobuf field ${field}`);
    return values[0];
  }
  return {
    one,
    tags: [...fields.keys()],
    all: (field: number) => fields.get(field) ?? [],
    text: (field: number) => new TextDecoder().decode(bytes(one(field))),
  };
}

// Representative native model discovery input; no installed or bundled catalog
// belongs to this extension's direct CCPA provider on the current SDK.
export const fixtureRoster = {
  models: {
    "gemini-3.8-flash-high": {
      model: "MODEL_PLACEHOLDER_M318",
      apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 1048576,
      maxOutputTokens: 65536,
      thinkingBudget: -1,
    },
    "gemini-4-argon-high": {
      model: "MODEL_PLACEHOLDER_M421",
      apiProvider: "API_PROVIDER_GOOGLE_EVERGREEN",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 1048576,
      maxOutputTokens: 65536,
      thinkingLevel: 3,
    },
    "claude-sonnet-5-5-high": {
      model: "MODEL_PLACEHOLDER_M405",
      apiProvider: "API_PROVIDER_ANTHROPIC_VERTEX",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 1000000,
      maxOutputTokens: 128000,
      thinkingLevel: 3,
    },
    "claude-sonnet-4-6": {
      model: "MODEL_PLACEHOLDER_M35",
      apiProvider: "API_PROVIDER_ANTHROPIC_VERTEX",
      supportsImages: true,
      supportsThinking: true,
      maxTokens: 200000,
      maxOutputTokens: 64000,
      thinkingBudget: 1024,
    },
    "gpt-oss-120b-medium": {
      model: "LOCAL_GPT_OSS_ENUM",
      apiProvider: "API_PROVIDER_OPENAI_VERTEX",
      maxTokens: 131072,
      maxOutputTokens: 32768,
    },
  },
};

interface FixtureAccount {
  readonly token: string;
  readonly accountId: string;
  readonly projectId: string;
  readonly roster: { readonly models: Record<string, unknown>; readonly imageGenerationModelIds?: readonly string[] };
}

// Only model probes and generation reach the caller's model-specific receiver.
export function fixtureFetch(options:
  | { accounts: readonly FixtureAccount[]; discoveryRequests: string[] }
  | { tokens: readonly string[]; baseUrl?: string; receive: FetchImpl },
): FetchImpl {
  // Optional controls and telemetry swallow transport failures. Check each
  // receiver in the test that created it, even without a loaded extension.
  const unexpectedRequests: string[] = [];
  onTestFinished(() => { expect(unexpectedRequests).toEqual([]); });
  const tokens = "tokens" in options ? options.tokens : options.accounts.map(({ token }) => token);
  const baseUrl = ("receive" in options ? options.baseUrl ?? CCPA_ENDPOINT : CCPA_ENDPOINT).replace(/\/+$/, "");
  const configBase = (process.env.AICODE_ENDPOINT_URL?.trim() || "https://aicode.googleapis.com").replace(/\/+$/, "");
  const flags = [{ name: "gzip-request-min-bytes", intValue: "1024" }];
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if ("discoveryRequests" in options) options.discoveryRequests.push(url);
    if ("receive" in options && (url === `${baseUrl}/v1internal:fetchAvailableModels` ||
      url === `${baseUrl}/v1internal:streamGenerateContent?alt=sse`)) return options.receive(input, init);
    try {
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization");
      const authenticated = tokens.some((token) => authorization === `Bearer ${token}`);
      if (url === "https://play.googleapis.com/log" && init?.method === "POST") {
        const source = protobuf(init.body).one(2);
        if ((source === 2747n && authenticated) || (source === 2992n && authorization === null))
          return new Response(null, { status: 204 });
        throw new Error(`Unexpected telemetry source or authorization for ${String(source)}`);
      }
      if (!authenticated || headers.get("x-aicode-account-track") !== "consumer")
        throw new Error("Expected account authorization and consumer track");
      if (url === `${configBase}/v1alpha:fetchConfig` && init?.method === "GET" && init.body == null)
        return Response.json({ experimentConfig: { experimentFlags: flags } });
      if (init?.method !== "POST") throw new Error("Expected a CCPA POST");
      const account = "accounts" in options
        ? options.accounts.find(({ token }) => authorization === `Bearer ${token}`) : undefined;
      if (account && url === `${CCPA_ENDPOINT}/v1internal:fetchAvailableModels`) {
        if (init.body !== JSON.stringify({ project: account.projectId }))
          throw new Error("Unexpected model discovery request");
        return Response.json(account.roster);
      }
      if (url === `${CCPA_ENDPOINT}/v1internal:loadCodeAssist`)
        return Response.json({
          cloudaicompanionProject: account?.projectId,
          currentTier: { id: "g1-pro-tier" },
          paidTier: { id: "g1-pro-tier" },
        });
      if (url === `${CCPA_ENDPOINT}/v1internal:listExperiments`)
        return Response.json({ experimentIds: [], flags });
      if (url === `${CCPA_ENDPOINT}/v1internal:fetchAdminControls` ||
        url === `${CCPA_ENDPOINT}/v1internal:retrieveUserQuotaSummary` ||
        ("receive" in options && url === `${baseUrl}/v1internal:writeTrajectoryAcls`))
        return Response.json({});
      if (url === `${CCPA_ENDPOINT}/v1internal:fetchUserInfo`)
        return Response.json({ userSettings: {}, regionCode: "KR" });
      throw new Error("Unexpected CCPA endpoint");
    } catch (error) {
      unexpectedRequests.push(`${init?.method} ${url}: ${String(error)}`);
      throw error;
    }
  };
}

export async function loadExtension(accounts: readonly FixtureAccount[] = [{
  token: "fixture-account-token",
  accountId: "fixture-account",
  projectId: "fixture-project",
  roster: fixtureRoster,
}], options: {
  cachedModels?: readonly Model[];
  startSession?: boolean;
  selectedModel?: Model;
} = {}) {
  let models: Model[] = [...(options.cachedModels ?? [])];
  let projected: Model[] = models;
  let selectedModel = options.selectedModel;
  const discoveryRequests: string[] = [];
  const operation = new AbortController();
  let registration: Registration | undefined;
  let payloadHook: unknown;
  let sessionStart: unknown;
  let shutdown: unknown;
  function project(rows: readonly Model[]): Model[] {
    const config = registration;
    if (!config) throw new Error("Missing fixture registration");
    const overlays = rows.map((model) => {
      const patch = config.models?.find(({ id }) => id === model.id);
      return patch ? buildModel({ ...toModelSpec(model), ...patch }) : model;
    });
    return config.models?.length ? config.oauth.modifyModels(overlays) : overlays;
  }
  antigravityExtension({
    on(event, handler) {
      if (event === "before_provider_request") payloadHook = handler;
      if (event === "session_start") sessionStart = handler;
      if (event === "session_shutdown") shutdown = handler;
    },
    async setModel(model) {
      selectedModel = model;
      return true;
    },
    registerProvider(id, config) {
      registration = config;
      registerOAuthProvider({ id, ...config.oauth });
      registerCustomApi(config.api, config.streamSimple, "antigravity-extension-test");
      projected = project(models);
    },
  });
  // Keep the shell override out of all overlapping fixtures.
  if (!cleanups.size) {
    // A module-level afterEach only belongs to the first test file to import this helper.
    onTestFinished(closeExtensions);
    inheritedGzipMinimum = process.env.AGY_GZIP_REQUEST_MIN_BYTES;
    delete process.env.AGY_GZIP_REQUEST_MIN_BYTES;
  }
  const close = () => {
    if (!cleanups.delete(close)) return;
    if (!cleanups.size) {
      if (inheritedGzipMinimum === undefined) delete process.env.AGY_GZIP_REQUEST_MIN_BYTES;
      else process.env.AGY_GZIP_REQUEST_MIN_BYTES = inheritedGzipMinimum;
    }
    if (typeof shutdown !== "function") throw new Error("Missing shutdown hook");
    shutdown({}, {
      model: selectedModel ?? projected.find((model) => model.provider === PROVIDER_ID),
      abort: () => operation.abort(),
    });
  };
  cleanups.add(close);
  const start = sessionStart;
  if (typeof start !== "function") {
    close();
    throw new Error("Missing session start hook");
  }
  const refresh = async () => {
    await start({}, {
      model: selectedModel,
      modelRegistry: {
        authStorage: { oauth: { async accessAll(provider: string) {
          if (provider !== PROVIDER_ID) throw new Error("Discovery requested the wrong credential provider");
          return accounts.map(({ token, projectId, accountId }) => ({
            ok: true,
            accessToken: token,
            apiKey: JSON.stringify({ token, projectId, accountId }),
            projectId,
            accountId,
          }));
        } } },
        async refreshDiscoverableProviders(providers: Iterable<string>, mode: string) {
          if (mode !== "online" || ![...providers].includes(PROVIDER_ID) || !registration)
            throw new Error("Missing online dynamic model manager");
          if (options.cachedModels !== undefined) {
            models = [...options.cachedModels];
            projected = project(models);
            return;
          }
          // Overlapping loads share one global fetch. Do not capture a sibling's
          // discovery receiver as the fetch to restore.
          const pending = discoveryDone;
          const done = Promise.withResolvers<void>();
          discoveryDone = done.promise;
          await pending;
          const previous = globalThis.fetch;
          try {
            globalThis.fetch = Object.assign(fixtureFetch({ accounts, discoveryRequests }), { preconnect: previous.preconnect });
            const rows = await registration.fetchDynamicModels(undefined);
            const { api } = registration;
            models = rows.map((row) => buildModel({ provider: PROVIDER_ID, api, ...row }));
            // ModelRegistry's dynamic overlays do not carry these account and
            // routing fields back. Its installed modifier must restore them.
            const overlays = models.map(({ accountAccess: _access, requestModelId: _route, ...model }) => model);
            projected = project(overlays);
          } finally {
            globalThis.fetch = previous;
            done.resolve();
          }
        },
        find: (provider: string, id: string) => projected.find((model) => model.provider === provider && model.id === id),
      },
    });
  };
  try {
    if (options.startSession !== false) await refresh();
    if (!registration) throw new Error("Missing provider registration");
  } catch (error) {
    close();
    throw error;
  }
  return {
    registration, modifyModels: registration.oauth.modifyModels, payloadHook, close, refresh, discoveryRequests,
    signal: operation.signal,
    get models() { return models; },
    get projected() { return projected; },
    get selectedModel() { return selectedModel; },
  };
}
