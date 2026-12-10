import { afterEach } from "bun:test";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { CCPA_ENDPOINT, PROVIDER_ID } from "./auth";
import antigravityExtension from "./index";

type Registration = Parameters<Parameters<typeof antigravityExtension>[0]["registerProvider"]>[1];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  unregisterOAuthProvider(PROVIDER_ID);
  unregisterCustomApis("antigravity-extension-test");
});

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
  const close = () => {
    if (typeof shutdown !== "function") throw new Error("Missing shutdown hook");
    shutdown({}, {
      model: selectedModel ?? projected.find((model) => model.provider === PROVIDER_ID),
      abort: () => operation.abort(),
    });
  };
  cleanups.push(close);
  const start = sessionStart;
  if (typeof start !== "function") throw new Error("Missing session start hook");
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
        const previous = globalThis.fetch;
        globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : input);
          const headers = new Headers(init?.headers);
          const account = accounts.find(({ token }) => headers.get("Authorization") === `Bearer ${token}`);
          if (url.href !== `${CCPA_ENDPOINT}/v1internal:fetchAvailableModels` || init?.method !== "POST" || !account ||
            init.body !== JSON.stringify({ project: account.projectId })) {
            throw new Error("Unexpected request in the isolated model discovery fixture");
          }
          return Response.json(account.roster);
        }, { preconnect: previous.preconnect });
        try {
          const rows = await registration.fetchDynamicModels(undefined);
          const { api } = registration;
          models = rows.map((row) => buildModel({ provider: PROVIDER_ID, api, ...row }));
          // ModelRegistry's dynamic overlays do not carry these account and
          // routing fields back. Its installed modifier must restore them.
          const overlays = models.map(({ accountAccess: _access, requestModelId: _route, ...model }) => model);
          projected = project(overlays);
        } finally {
          globalThis.fetch = previous;
        }
      },
      find: (provider: string, id: string) => projected.find((model) => model.provider === provider && model.id === id),
    },
    });
  };
  if (options.startSession !== false) await refresh();
  if (!registration) throw new Error("Missing provider registration");
  return {
    registration, modifyModels: registration.oauth.modifyModels, payloadHook, close, refresh,
    signal: operation.signal,
    get models() { return models; },
    get projected() { return projected; },
    get selectedModel() { return selectedModel; },
  };
}
