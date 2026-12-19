import { oauthAccountKey, type AuthStorage } from "@oh-my-pi/pi-ai";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { z } from "zod";
import { antigravityOAuth, CCPA_ENDPOINT, isAntigravityTokenRequest, isAntigravityUserinfoRequest, PROVIDER_ID } from "./auth";
import { clearNativeControlState, type NativeControlCredentials, type NativeControlEvent, warmNativeControlPlane } from "./native-control";
import { tokenExpiryMs } from "./native-config-store";
import { clearNativeModels, discoverNativeModels, nativeModelDetails, type NativeModelSpec } from "./native-models";
import { sendNativeTelemetry } from "./native-telemetry";
import { createNativeTelemetryContext } from "./native-telemetry-context";
import { accountProfileKey } from "./native-wire-identity";
import { nativeAgentRequest, type ProtocolContext } from "./protocol";
import { API_ID, streamAntigravity } from "./stream";
import { antigravityFetch, ccpaOperation, closeAntigravityTransport, getAntigravityTransportSignal } from "./transport";
import { antigravityUsage } from "./usage";

const apiKey = z.object({
  token: z.string().min(1),
  projectId: z.string().optional(),
  email: z.string().optional(),
  accountId: z.string().optional(),
  expiresAt: z.number().optional(),
  expires: z.number().optional(),
});

function discoveryCredentials(key: string): z.infer<typeof apiKey> | undefined {
  // OAuthAccess exposes the deadline only through the provider's serialized key.
  if (!key.trimStart().startsWith("{")) return undefined;
  try {
    return apiKey.safeParse(JSON.parse(key)).data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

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

async function readRequestBody(request: Request, signal: AbortSignal, inspectForm: boolean): Promise<ArrayBuffer> {
  if (request.bodyUsed) throw new TypeError("Request body has already been consumed.");
  const reader = (inspectForm ? request.clone() : request).body?.getReader();
  if (!reader) return new ArrayBuffer(0);
  const cancel = () => {
    // Both branches of a cloned form must cancel to stop its source. Do not
    // wait for the source's cleanup before rejecting the aborted fetch.
    const pending = [reader.cancel(signal.reason)];
    if (inspectForm && request.body) pending.push(request.body.cancel(signal.reason));
    void Promise.allSettled(pending);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) {
      cancel();
      signal.throwIfAborted();
    }
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return Bun.concatArrayBuffers(chunks);
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export default function antigravityExtension(pi: ExtensionAPI): void {
  let auth: Pick<AuthStorage["oauth"], "accessAll"> | undefined;
  let catalog = new Map<string, Model>();
  let hasBootstrap = false;
  let released = false;

  async function fetchDynamicModels(key: string | undefined): Promise<readonly NativeModelSpec[]> {
    // ModelRegistry only passes its preferred key to custom managers. Once it
    // supplies the session context, resolve every signed-in account instead.
    const accountSource = auth;
    const accounts: (NativeControlCredentials & { account: string | undefined; profileKey: string })[] = [];
    for (const result of (await accountSource?.accessAll(PROVIDER_ID)) ?? []) {
      // Do not replace an authoritative catalog with a partial account union.
      if (!result.ok) throw new Error("Could not resolve all Antigravity discovery accounts.");
      const credentials = discoveryCredentials(result.apiKey);
      accounts.push({
        token: result.accessToken, projectId: result.projectId, account: oauthAccountKey(result),
        profileKey: accountProfileKey({
          accountId: credentials?.accountId || result.accountId,
          email: credentials?.email || result.email,
          credentialId: result.credentialId,
          token: result.accessToken,
        }),
        expiresAt: tokenExpiryMs(credentials?.expiresAt ?? credentials?.expires),
      });
    }
    if (key && accounts.length === 0) {
      // CLI discovery can pass a bare access token before session_start.
      const { token, projectId, accountId, email, expiresAt, expires } = apiKey.parse(
        key.trimStart().startsWith("{") ? JSON.parse(key) : { token: key },
      );
      accounts.push({
        token, projectId, account: accountId ?? email ?? projectId,
        profileKey: accountProfileKey({ accountId, email, token }),
        expiresAt: tokenExpiryMs(expiresAt ?? expires),
      });
    }
    if (released) return [];
    const activeFetch = globalThis.fetch;
    const rosters = await Promise.all(accounts.map(async (account) => {
      const roster = { account: account.account, models: await discoverNativeModels(account) };
      const first = roster.models[0];
      if (released || !account.projectId || !first) return roster;
      const model = first.requestModelId ?? first.id;
      const modelEnum = nativeModelDetails(account, model).model;
      const lifetime = getAntigravityTransportSignal();
      const events: NativeControlEvent[] = [];
      const startedAt = Date.now();
      await warmNativeControlPlane(account, activeFetch, (event) => events.push(event));
      const endedAt = Date.now();
      if (events.length && !lifetime.aborted) {
        const context = createNativeTelemetryContext({
          accountKey: account.profileKey,
          model,
          modelName: first.name,
          modelEnum,
          startedAt,
          endedAt,
          durationMs: Math.max(0, endedAt - startedAt),
          outcome: "success",
        });
        void sendNativeTelemetry(account.token, "startup", activeFetch, context);
      }
      return roster;
    }));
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

  // Let the host decorate native requests before the Go bridge frames them.
  if (!fetchInstallation) {
    const previous = globalThis.fetch;
    const current: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = input instanceof Request ? input : undefined;
        const headers = new Headers(init?.headers ?? request?.headers);
        const url = new URL(input instanceof Request ? input.url : input);
        const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
        const ua = headers.get("user-agent");
        const nativeAgent = ua?.startsWith("antigravity/cli/") || ua?.startsWith("antigravity/hub/");
        const ccpa = nativeAgent && ccpaOperation(url) !== undefined;
        const fetchConfig = method === "GET" && nativeAgent && url.pathname.endsWith("/v1alpha:fetchConfig") &&
          headers.get("x-aicode-account-track") === "consumer";
        const telemetry = method === "POST" && url.href === "https://play.googleapis.com/log" && ua === "Go-http-client/2.0";
        const userinfo = method === "GET" && isAntigravityUserinfoRequest(url, ua);
        const token = method === "POST" && url.href === "https://oauth2.googleapis.com/token";
        if (!(ccpa || fetchConfig || telemetry || userinfo || token)) return previous(input, init);
        const inherited = request && {
          signal: init?.signal === undefined ? request.signal : init.signal,
          redirect: init?.redirect ?? request.redirect,
        };
        const { body: override, ...options } = init ?? {};
        let body = override ?? undefined;
        if ((method === "GET" || method === "HEAD") && (body !== undefined || request?.body))
          throw new TypeError("Request with GET/HEAD method cannot have a body.");
        if (request && body === undefined && method === "POST") {
          // Only inspect a native form. A different OAuth client still needs the original body.
          if (token && (ua !== "Go-http-client/1.1" ||
            !headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))) return previous(input, init);
          const lifetime = getAntigravityTransportSignal();
          const signal = inherited?.signal ? AbortSignal.any([inherited.signal, lifetime]) : lifetime;
          body = await readRequestBody(request, signal, token);
          if (token) {
            if (!isAntigravityTokenRequest(url, new TextDecoder().decode(body))) return previous(input, init);
            // The clone supplied the bytes. Mark the matching original consumed.
            await request.body?.cancel();
          }
          signal.throwIfAborted();
        } else if (token && !isAntigravityTokenRequest(url, body)) return previous(input, init);
        if (ccpa) headers.set("X-Aicode-Account-Track", "consumer");
        const routedInit = {
          ...options,
          ...inherited,
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          http2: telemetry,
        };
        return antigravityFetch(url, routedInit);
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
      clearNativeControlState();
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
