import { oauthAccountKey, type AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { z } from "zod";
import { antigravityOAuth, CCPA_ENDPOINT, isAntigravityTokenRequest, PROVIDER_ID } from "./auth";
import { clearNativeModels, discoverNativeModels, type NativeModelSpec } from "./native-models";
import { nativeAgentRequest, type ProtocolContext } from "./protocol";
import { API_ID, streamAntigravity } from "./stream";
import { antigravityFetch, ccpaOperation, closeAntigravityTransport } from "./transport";
import { antigravityUsage } from "./usage";

const apiKey = z.object({
  token: z.string().min(1),
  projectId: z.string().optional(),
  email: z.string().optional(),
  accountId: z.string().optional(),
});

type RosterModel = Pick<NativeModelSpec, "id" | "name" | "baseUrl" | "input" | "cost" | "contextWindow" | "maxTokens"> & {
  reasoning?: boolean;
  thinking?: NonNullable<ModelSpec["thinking"]>;
};

// Structural subset of the current 19.4 ExtensionAPI, so the CLI is not a dependency.
interface ExtensionAPI {
  on(event: "session_start", handler: (event: unknown, context: {
    readonly model: Model | undefined;
    readonly modelRegistry: {
      readonly authStorage: { readonly oauth: Pick<AuthStorage["oauth"], "accessAll"> };
      refreshDiscoverableProviders(providers: Iterable<string>, strategy: "online"): Promise<void>;
      find(provider: string, id: string): Model | undefined;
    };
  }) => Promise<void>): void;
  on(
    event: "before_provider_request",
    handler: (event: { readonly payload: unknown }, context: ProtocolContext) => unknown,
  ): void;
  on(event: "session_shutdown", handler: (event: unknown, context: {
    readonly model: Model | undefined;
    abort(): void;
  }) => void): void;
  setModel(model: Model): Promise<boolean>;
  registerProvider(id: string, config: {
    api: Api;
    streamSimple: typeof streamAntigravity;
    baseUrl: string;
    oauth: typeof antigravityOAuth & { modifyModels: (models: Model[]) => Model[] };
    usage: typeof antigravityUsage;
    fetchDynamicModels(apiKey: string | undefined): Promise<readonly RosterModel[]>;
    models?: Pick<RosterModel, "id" | "name">[];
  }): void;
}

let fetchInstallation: { previous: typeof fetch; current: typeof fetch; users: number } | undefined;

export default function antigravityExtension(pi: ExtensionAPI): void {
  let auth: Pick<AuthStorage["oauth"], "accessAll"> | undefined;
  let catalog = new Map<string, Model>();
  let hasBootstrap = false;
  let released = false;

  async function fetchDynamicModels(key: string | undefined): Promise<readonly NativeModelSpec[]> {
    // ModelRegistry only passes its preferred key to custom managers. Once it
    // supplies the session context, resolve every signed-in account instead.
    const accountSource = auth;
    const accounts: { token: string; projectId?: string | undefined; account: string | undefined }[] = [];
    for (const result of (await accountSource?.accessAll(PROVIDER_ID)) ?? []) {
      // Do not replace an authoritative catalog with a partial account union.
      if (!result.ok) throw new Error("Could not resolve all Antigravity discovery accounts.");
      accounts.push({ token: result.accessToken, projectId: result.projectId, account: oauthAccountKey(result) });
    }
    if (key && accounts.length === 0) {
      const { token, projectId, accountId, email } = apiKey.parse(JSON.parse(key));
      accounts.push({ token, projectId, account: accountId ?? email ?? projectId });
    }
    const rosters = await Promise.all(accounts.map(async (account) => ({
      account: account.account,
      models: await discoverNativeModels(account),
    })));
    const union = new Map<string, NativeModelSpec>();
    for (const { account, models } of rosters) {
      for (const model of models) {
        const row = union.get(model.id) ?? model;
        const thinking = row.thinking ?? model.thinking;
        union.set(model.id, {
          ...row,
          reasoning: row.reasoning === true || model.reasoning === true,
          ...(thinking ? { thinking: {
            ...thinking,
            efforts: THINKING_EFFORTS.filter((effort) =>
              row.thinking?.efforts?.includes(effort) || model.thinking?.efforts?.includes(effort)),
            effortRouting: { ...row.thinking?.effortRouting, ...model.thinking?.effortRouting },
          } } : {}),
          ...(account === undefined ? {} : { accountAccess: { ...row.accountAccess, [account]: {} } }),
        });
      }
    }
    const models = [...union.values()];
    // CLI-only loading drains registration before discovery and never runs
    // session_start. Its single key is useful for listing models, but a queued
    // re-registration would not activate a modifier or prove account coverage.
    if (released || !accountSource || accountSource !== auth) return models;
    catalog = new Map(models.map((model) => [model.id, buildModel(model)]));
    const first = models[0];
    if (!hasBootstrap && first) {
      // SDK 19.4 only installs model modifiers when `models` is nonempty.
      // Reference a genuine row without pinning its discovered capacities.
      pi.registerProvider(PROVIDER_ID, { ...config, models: [{ id: first.id, name: first.name }] });
      hasBootstrap = true;
    }
    return models;
  }

  function modifyModels(rows: Model[]): Model[] {
    const existing = new Map(rows.filter((model) => model.provider === PROVIDER_ID).map((model) => [model.id, model]));
    const projected = rows.filter((model) => model.provider !== PROVIDER_ID);
    for (const [id, native] of catalog) {
      const model = existing.get(id);
      // Honor the host's limits/headers on discovered rows while restoring
      // metadata its dynamic provider model definition cannot represent.
      projected.push(model ? {
        ...model,
        api: API_ID,
        reasoning: native.reasoning,
        ...(native.accountAccess ? { accountAccess: native.accountAccess } : {}),
        ...(native.requestModelId ? { requestModelId: native.requestModelId } : {}),
        ...(native.thinking ? { thinking: native.thinking } : {}),
      } : native);
    }
    return projected;
  }

  const config = {
    api: API_ID,
    baseUrl: CCPA_ENDPOINT,
    streamSimple: streamAntigravity,
    fetchDynamicModels,
    oauth: { ...antigravityOAuth, modifyModels },
    usage: antigravityUsage,
  };
  pi.registerProvider(PROVIDER_ID, config);

  // Let the host decorate the fetch first; only direct CCPA and this installed
  // application's Google token requests use the native HTTP framing.
  if (!fetchInstallation) {
    const previous = globalThis.fetch;
    const current: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        const url = new URL(input instanceof Request ? input.url : input);
        const ua = headers.get("user-agent");
        const ccpa = (ua?.startsWith("antigravity/cli/") || ua?.startsWith("antigravity/hub/")) &&
          ccpaOperation(url) !== undefined;
        return ccpa || isAntigravityTokenRequest(url, init?.body)
          ? antigravityFetch(input, init)
          : previous(input, init);
      },
      { preconnect: previous.preconnect },
    );
    fetchInstallation = { previous, current, users: 0 };
    globalThis.fetch = current;
  }
  const installation = fetchInstallation;
  installation.users++;
  pi.on("session_shutdown", (_event, context) => {
    if (released) return;
    released = true;
    if (context.model?.provider === PROVIDER_ID) context.abort();
    if (--installation.users === 0) {
      if (globalThis.fetch === installation.current) globalThis.fetch = installation.previous;
      fetchInstallation = undefined;
      clearNativeModels();
      closeAntigravityTransport();
    }
  });
  pi.on("before_provider_request", (event, context) => nativeAgentRequest(event.payload, context));
  pi.on("session_start", async (_event, context) => {
    const registry = context.modelRegistry;
    auth = registry.authStorage.oauth;
    // Online obtains each account's raw fields; the host's normalized cache
    // alone cannot drive the native wire adapter.
    await registry.refreshDiscoverableProviders([PROVIDER_ID], "online");
    if (!released && context.model?.provider === PROVIDER_ID) {
      const selected = registry.find(PROVIDER_ID, context.model.id);
      if (selected) await pi.setModel(selected);
    }
  });
}
