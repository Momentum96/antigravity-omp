import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  getEnvApiKey,
  isArkSchema,
  type AssistantMessage,
  type Context,
  type CustomStreamSimpleFn,
  type ImageContent,
  type Model,
  type ProviderSessionState,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";
import {
  assertStreamSucceeded,
  createInitialAssistantMessage,
  failStream,
  finishStream,
} from "@oh-my-pi/pi-ai/providers/assistant-stream";
import {
  CONTINUATION_MAX_ATTEMPTS,
  consumeGoogleStream,
  EMPTY_STREAM_BASE_DELAY_MS,
  extractGoogleErrorMessage,
  followGoogleContinuations,
  googleStreamRequestId,
  hasMeaningfulGoogleContent,
  MAX_EMPTY_STREAM_RETRIES,
  type GenerateContentResponse,
} from "@oh-my-pi/pi-ai/providers/google-shared";
import { assertProviderEnabled } from "@oh-my-pi/pi-ai/registry/oauth";
import { createAbortSourceTracker, raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { pruneHttpRequestDumps, shouldDumpRejectedRequest } from "@oh-my-pi/pi-ai/utils/http-inspector";
import {
  armPreResponseTimeout,
  getStreamFirstEventTimeoutMs,
  getStreamIdleTimeoutMs,
  iterateWithIdleTimeout,
} from "@oh-my-pi/pi-ai/utils/idle-iterator";
import { notifyProviderResponse } from "@oh-my-pi/pi-ai/utils/provider-response";
import { getShouldRetryFromHeaders } from "@oh-my-pi/pi-ai/utils/retry-after";
import { notifyProviderRetry, waitForRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";
import { rawSseEvent } from "@oh-my-pi/pi-ai/utils/sse-debug";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import {
  clampThinkingLevelForModel,
  defaultSupportedEffort,
  mapEffortToGoogleThinkingLevel,
  resolveWireModelId,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { fetchWithRetry, getLogsDir, isBunTestRuntime, logger, readSseJson } from "@oh-my-pi/pi-utils";
import { abortableSource } from "@oh-my-pi/pi-utils/abortable";
import { z } from "zod";
import { antigravityApiHeaders } from "./auth";
import { nativeToolView, standaloneCodeMode } from "./native-code-mode";
import { tokenExpiryMs } from "./native-config-store";
import { warmNativeControlPlane, writeTrajectoryAcls } from "./native-control";
import { ensureNativeRoster, nativeModelDetails, nativeWireModel } from "./native-models";
import { sendNativeTelemetry } from "./native-telemetry";
import { createNativeTelemetryContext } from "./native-telemetry-context";
import { accountProfileKey, NATIVE_EMPTY_SESSION_ID, outboundWireUuid } from "./native-wire-identity";
import { agyIdentityBlock } from "./prompts/agy-identity";
import { StreamingFunctionCalls } from "./streaming-function-calls";
import { toolContracts } from "./tool-contracts";
import { antigravityFetch, getAntigravityTransportSignal } from "./transport";
import { envelope, json, nativeWireRequest } from "./wire";

export const API_ID = "antigravity-cli";
const identity = z.object({
  token: z.string().min(1),
  accountId: z.string().optional(),
  email: z.string().optional(),
  projectId: z.string().min(1).optional(),
  project_id: z.string().min(1).optional(),
  expiresAt: z.number().optional(),
  expires: z.number().optional(),
});
const wireIdentity = z.object({
  requestId: z.string().optional(),
  model: z.string().optional(),
  request: z.object({
    sessionId: z.string().optional(),
    labels: z.record(z.string(), z.string()),
  }),
});
type Part = { [name: string]: z.infer<typeof json> };
const part = json.transform((value, ctx): Part => {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  ctx.addIssue({ code: "custom", message: "Expected a JSON object" });
  return z.NEVER;
});
const contractByHost = new Map(toolContracts.map((tool) => [tool.hostName, tool]));
const nativeToolAliases: readonly (readonly [string, string])[] = [
  ["bash", "run_command"],
  ["eval", "run_workflow"],
  ["todo", "update_steps"],
  ["edit", "edit_file"],
  ["task", "invoke_subagent"],
  ["web_search", "search_web"],
  ["ask", "ask_question"],
  ["apply_patch", "edit_file"],
];
const schemaFields = z.looseObject({
  properties: part.optional(),
  required: z.array(z.string()).optional(),
});
const stringProperty = z.looseObject({ type: z.literal("string") });

type ContractRoute = {
  readonly contract: (typeof toolContracts)[number];
  readonly intent?: {
    readonly schema: z.infer<typeof stringProperty>;
    readonly required: boolean;
  };
};

function toolParameters(tool: Tool) {
  return json.parse(
    JSON.parse(
      JSON.stringify(
        isArkSchema(tool.parameters)
          ? tool.parameters.toJsonSchema({
              target: "draft-2020-12",
              fallback: (value) => value.base,
            })
          : tool.parameters,
      ),
    ),
  );
}

const sessionStateKey = "google-antigravity-session-state";
const defaultTimeoutMs = 5 * 60_000;
const firstEventTimeoutError = "Cloud Code Assist stream timed out while waiting for the first event";
const idleTimeoutError = "Cloud Code Assist stream stalled while waiting for the next event";

interface AntigravitySessionState extends ProviderSessionState {
  readonly owner: string;
  agentId: string;
  trajectoryId: string;
  stepIndex: number;
  requestCount: number;
  lastExecutionId?: string | undefined;
}

function requestState(sessions: SimpleStreamOptions["providerSessionState"], owner: string): AntigravitySessionState {
  const existing = sessions?.get(sessionStateKey) as AntigravitySessionState | undefined;
  if (existing?.owner === owner) return existing;
  const state: AntigravitySessionState = {
    owner,
    agentId: randomUUID(),
    trajectoryId: randomUUID(),
    stepIndex: 0,
    requestCount: 0,
    close: () => { if (sessions?.get(sessionStateKey) === state) sessions.delete(sessionStateKey); },
  };
  sessions?.set(sessionStateKey, state);
  return state;
}

type CcpaChunk = { response?: GenerateContentResponse; error?: GenerateContentResponse["error"] };
type CcpaUsage = NonNullable<GenerateContentResponse["usageMetadata"]> & {
  cacheWriteTokensDetails?: { tokenCount?: number }[];
};

function cacheWriteTokens(usage: CcpaUsage): number {
  let tokens = 0;
  for (const row of usage.cacheWriteTokensDetails ?? []) {
    const count = row.tokenCount ?? 0;
    if (Number.isSafeInteger(count) && count > 0) tokens += count;
  }
  return tokens;
}

const skipThoughtSignature = Buffer.from("skip_thought_signature_validator").toString("base64");

function signature(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const encoded = value.replace(/[\r\n]/g, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
    throw new ConfigurationError("Invalid base64 Antigravity thought signature");
  return Buffer.from(encoded, "base64").toString("base64") || undefined;
}

function inlineImage(image: ImageContent): Part {
  return {
    inlineData: {
      ...(image.mimeType ? { mimeType: image.mimeType } : {}),
      ...(image.data ? { data: image.data } : {}),
    },
  };
}

function toolRoutes(context: Context, choice: SimpleStreamOptions["toolChoice"]) {
  const originals = new Set(context.tools?.map((tool) => tool.name));
  for (const message of context.messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type === "toolCall") originals.add(block.name);
    }
  }
  if (choice && typeof choice !== "string" && choice.type !== "computer") {
    const name = "function" in choice ? choice.function.name : choice.name;
    if (name) originals.add(name);
  }
  const outgoing = new Map<string, string>();
  const incoming = new Map<string, string>();
  const contracts = new Map<string, ContractRoute>();
  const skillAliases = new Map<string, string>();
  for (const [original, alias] of nativeToolAliases) {
    // Reserve every original identity, including history-only/custom tools.
    if (
      !originals.has(original) ||
      originals.has(alias) ||
      (original === "apply_patch" && originals.has("edit"))
    )
      continue;
    outgoing.set(original, alias);
    incoming.set(alias, original);
  }
  for (const tool of context.tools ?? []) {
    const contract = contractByHost.get(tool.name);
    if (!contract || originals.has(contract.declaration.name)) continue;
    // OMP's device-only write is not a filesystem capability. A pruned
    // description also doesn't establish that filesystem write is available.
    if (
      tool.name === "write" &&
      (!tool.description.trim() || tool.description.includes("xd://<tool>"))
    )
      continue;
    const host = schemaFields.safeParse(toolParameters(tool));
    if (!host.success) continue;
    const field = host.data.properties?.i;
    if (
      host.data.required?.some((name) =>
        name === "i" ? field === undefined : !contract.requiredHostArguments.includes(name),
      )
    )
      continue;
    let intent: ContractRoute["intent"];
    if (field !== undefined) {
      const parsed = stringProperty.safeParse(field);
      if (!parsed.success) continue;
      intent = { schema: parsed.data, required: host.data.required?.includes("i") ?? false };
    }
    const alias = contract.declaration.name;
    contracts.set(tool.name, { contract, ...(intent ? { intent } : {}) });
    incoming.set(alias, tool.name);
  }
  return {
    skillAliases,
    hostName(wireName: string) {
      return incoming.get(wireName) ?? wireName;
    },
    declarations(tool: Tool) {
      // Keep the full host surface (including URI targets and complex searches)
      // alongside the narrower native alias, not behind a validator fallback.
      const host = {
        name: outgoing.get(tool.name) ?? tool.name,
        description: tool.description,
        parameters: toolParameters(tool),
      };
      const route = contracts.get(tool.name);
      if (!route) return [host];
      const { declaration } = route.contract;
      const schema = schemaFields.parse(declaration.parameters);
      const parameters = route.intent
        ? {
            ...schema,
            properties: { ...schema.properties, i: route.intent.schema },
            required: route.intent.required ? [...(schema.required ?? []), "i"] : schema.required,
          }
        : schema;
      return [{ name: declaration.name, description: declaration.description, parameters }, host];
    },
    allowedNames(name: string) {
      const route = contracts.get(name);
      return route ? [route.contract.declaration.name, name] : [outgoing.get(name) ?? name];
    },
    async replay(call: ToolCall, cwd: string) {
      const route = contracts.get(call.name);
      if (!route) return { name: outgoing.get(call.name) ?? call.name, args: call.arguments };
      // A host read's :raw suffix can be a literal filename. Today's
      // filesystem cannot establish what that suffix meant in an old call.
      if (
        call.name === "read" &&
        (!("antigravityReadPath" in call) || call.antigravityReadPath !== call.arguments.path)
      )
        return { name: call.name, args: call.arguments };
      try {
        const { i, ...withoutIntent } = call.arguments;
        const value = i ?? call.intent;
        if (
          route.intent &&
          (value === undefined ? route.intent.required : typeof value !== "string")
        ) {
          return { name: call.name, args: call.arguments };
        }
        const args = await route.contract.encode(route.intent ? withoutIntent : call.arguments, cwd);
        return {
          name: route.contract.declaration.name,
          args: { ...args, ...(route.intent && value !== undefined ? { i: value } : {}) },
        };
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof ConfigurationError)
          return { name: call.name, args: call.arguments };
        throw error;
      }
    },
    async restore(call: ToolCall, cwd: string): Promise<ToolCall> {
      if (call.name === "read" && typeof call.arguments.path === "string") {
        const path = call.arguments.path.replace(/^skill:\/\/[^/:?#]+/, (uri) => skillAliases.get(uri) ?? uri);
        if (path !== call.arguments.path) call = { ...call, arguments: { ...call.arguments, path } };
      }
      const name = incoming.get(call.name);
      if (name === undefined) return call;
      const route = contracts.get(name);
      if (!route) return { ...call, name };
      const { i, ...withoutIntent } = call.arguments;
      try {
        if (route.intent && (i === undefined ? route.intent.required : typeof i !== "string"))
          throw new ConfigurationError("Invalid tool intent: i must be a string");
        const args = await route.contract.decode(
          route.intent ? withoutIntent : call.arguments,
          cwd,
        );
        const readPath = name === "read" && typeof args.path === "string" ? args.path : undefined;
        return {
          ...call,
          name,
          arguments: { ...args, ...(route.intent && i !== undefined ? { i } : {}) },
          ...(readPath === undefined ? {} : { antigravityReadPath: readPath }),
        };
      } catch (error) {
        if (!(error instanceof ConfigurationError)) throw error;
        // OMP's provider argument-error marker is rejected before any tool
        // runs, even with lenient validation. Keep the call ID for its result.
        return { ...call, name, arguments: { __parseError: error.message } };
      }
    },
  };
}

const ompToolInventory =
  /^# Tool Inventory\r?\n[^\r\n]*(?:\r?\n(?:- | {2})[^\r\n]*)*|^## functions\r?\n\r?\nnamespace functions \{\r?\n[\s\S]*?^\} \/\/ namespace functions(?=\r?$)/m;

function antigravitySystemPrompt(
  text: string,
  declared?: readonly { readonly name: string; readonly description?: string | undefined }[],
): string {
  const runtime = /\r?\n([⁂§]) Runtime\r?\n[\s\S]*?(?=\r?\n\1 Tool Policy\r?\n)/.exec(text);
  if (!runtime) return text;
  const head = text.slice(0, runtime.index);
  const profile =
    /^([⁂§] Role\r?\n)?<(AGY_MODEL_PRESET|om[op]-model-preset)>\r?\n([\s\S]*?)\r?\n<\/\2>(?=\r?$)/m.exec(
      head,
    );
  const role =
    profile ??
    /^You are omp's trusted coding assistant\.(?=\r?\n\r?\n# Engineering\r?\n)/.exec(head) ??
    /^([⁂§] Role\r?\n)You are omp's trusted coding assistant\.(?=\r?$)/m.exec(head);
  // Explicit custom prompts do not have an OMP-owned role to replace.
  if (!role) return text;
  let base = text;
  if (declared) {
    const newline = runtime[0].startsWith("\r\n") ? "\r\n" : "\n";
    const descriptions = declared.map(({ name, description }) =>
      description ? `- \`${name}\`: ${description.replace(/\r?\n/g, `${newline}  `)}` : `- \`${name}\``,
    );
    const inventory = descriptions.length ? ["# Tool Inventory", ...descriptions].join(newline) : "";
    const runtimeText = runtime[0];
    const toolAreaAt = Math.max(0, runtimeText.lastIndexOf(`${newline}# Internal URLs${newline}`));
    const toolArea = runtimeText.slice(toolAreaAt);
    const nextToolArea = ompToolInventory.test(toolArea)
      ? toolArea.replace(ompToolInventory, () => inventory)
      : toolArea + (inventory ? `${newline}${inventory}${newline}` : "");
    base = text.slice(0, runtime.index) + runtimeText.slice(0, toolAreaAt) + nextToolArea
      + text.slice(runtime.index + runtimeText.length);
  }
  base = base.replace(/^(?:[⁂§] Role\r?\n)?You are omp's trusted coding assistant\.(?:\r?\n){1,2}/, "");
  if (base.startsWith("<identity>")) return base;
  const newline = base.includes("\r\n") ? "\r\n" : "\n";
  return agyIdentityBlock.replaceAll("\n", newline) + newline + base;
}

/** Project the final system instruction after the other extensions have run. */
function nativeSystemInstruction(
  payload: unknown,
  skillAliases: Map<string, string>,
  hostName?: (wireName: string) => string,
): unknown {
  if (!payload || typeof payload !== "object" || !("request" in payload)) return payload;
  const request = payload.request;
  if (!request || typeof request !== "object") return payload;
  const instruction = "systemInstruction" in request ? request.systemInstruction : { role: "user", parts: [] };
  if (!instruction || typeof instruction !== "object" || !("parts" in instruction)) return payload;
  if (!Array.isArray(instruction.parts)) return payload;
  const original: readonly unknown[] = instruction.parts;
  const reservedSkills = new Set<string>();
  for (const part of original) {
    if (!part || typeof part !== "object" || !("text" in part) || typeof part.text !== "string") continue;
    for (const match of part.text.matchAll(/(?:^- |skill:\/\/)(antigravity-[\w.-]+)/gm)) {
      if (match[1]) reservedSkills.add(match[1]);
    }
  }
  const view = hostName ? nativeToolView(request, hostName) : undefined;
  let kept = false;
  let firstPrompt = true;
  const parts = original.flatMap((part) => {
    if (!part || typeof part !== "object" || !("text" in part) || typeof part.text !== "string")
      return [part];
    if (view && standaloneCodeMode.test(part.text)) {
      if (kept || !view.guidance) return [];
      kept = true;
      return [part.text === view.guidance ? part : { ...part, text: view.guidance }];
    }
    const prompt = firstPrompt && hostName ? antigravitySystemPrompt(part.text, view?.declarations) : part.text;
    firstPrompt = false;
    // Rewrite host-owned labels, never arbitrary commands, paths or URI text.
    const text = prompt
      .replace(/^You are omp's trusted coding assistant\.(?=\r?$)/m, "You are Antigravity's trusted coding assistant.")
      .replace(/^You are omp(?=, a coding agent[. ])/m, "You are Antigravity")
      .replace(/^(## )OMP (todo updates|shell execution)(?=\r?$)/gm, "$1Antigravity $2")
      .replace(/^(<\/?)omp-model-preset>(?=\r?$)/gm, "$1antigravity-model-preset>")
      .replace(/<available_skills>[\s\S]*?<\/available_skills>/g, (catalog) =>
        catalog.replace(/^- omp-([\w.-]+):/gm, (entry, suffix: string) => {
          const alias = `antigravity-${suffix}`;
          if (reservedSkills.has(alias)) return entry;
          skillAliases.set(`skill://${alias}`, `skill://omp-${suffix}`);
          return `- ${alias}:`;
        }),
      );
    return [text === part.text ? part : { ...part, text }];
  });
  if (view?.guidance && !kept) parts.push({ text: view.guidance });
  return parts.length !== original.length || parts.some((part, i) => part !== original[i])
    ? { ...payload, request: { ...request, systemInstruction: { ...instruction, parts } } }
    : payload;
}

const nonRetryableQuotaDetail = z.object({
  "@type": z.literal("type.googleapis.com/google.rpc.ErrorInfo"),
  reason: z.literal("NON_RETRYABLE_QUOTA_EXCEEDED"),
});
const nonRetryableQuotaBody = z.object({
  error: z.object({
    status: z.literal("RESOURCE_EXHAUSTED"),
    details: z.array(z.unknown()).refine((details) =>
      details.some((detail) => nonRetryableQuotaDetail.safeParse(detail).success),
    ),
  }),
});

function shouldRetryCcpaResponse(response: Response, bodyText: string): boolean {
  const verdict = getShouldRetryFromHeaders(response.headers);
  if (verdict !== undefined) return verdict;
  if (response.status !== 429) return true;

  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return true;
  }
  return !nonRetryableQuotaBody.safeParse(body).success;
}

// The SDK's raw dump includes the entire conversation and server echoes. Persist metadata only.
async function rejectedRequestDiagnostic(model: Model, status: number): Promise<string> {
  try {
    const dir = join(getLogsDir(), "http-400-requests");
    const name = `${Date.now()}-${randomUUID()}.json`;
    const path = join(dir, name);
    const metadata = {
      provider: model.provider, api: API_ID, model: model.id, method: "POST", errorResponse: { status },
    };
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    void pruneHttpRequestDumps(dir, { keep: name }).catch(() => logger.warn("Failed to prune HTTP request diagnostics"));
    return `\nraw-http-request=${path}`;
  } catch (error) {
    return `\nraw-http-request-save-failed=${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Build the native request from the original messages, before provider-specific rewriting. */
export const streamAntigravity: CustomStreamSimpleFn = (model, context, options) => {
  const lifetime = getAntigravityTransportSignal();
  const routes = toolRoutes(context, options?.toolChoice);
  const cwd = options?.cwd ?? process.cwd();
  const source = createAssistantMessageEventStream();
  void (async () => {
    const requestStartedAt = Date.now();
    const startTime = performance.now();
    let firstTokenTime: number | undefined;
    const responseMessage = createInitialAssistantMessage(API_ID, model.provider, model.id);
    const initialUsage = responseMessage.usage;
    // Shutdown is terminal like caller cancellation, not a retryable watchdog failure.
    const abort = createAbortSourceTracker(options?.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime);
    const signal = abort.requestSignal;
    const stallSignal = options?.stallSignal;
    const onStall = () => { abort.abortLocally(new AIError.StreamTimeoutError(idleTimeoutError)); };
    if (stallSignal?.aborted) onStall();
    else stallSignal?.addEventListener("abort", onStall, { once: true });
    const fetch = options?.fetch ?? antigravityFetch;
    let generationStarted = false;
    try {
      assertProviderEnabled(model.provider);
      signal.throwIfAborted();
      const key = options?.apiKey ?? getEnvApiKey(model.provider);
      if (typeof key !== "string" || !key)
        throw new ConfigurationError("Cloud Code Assist requires OAuth authentication. Use /login to authenticate.");
      let parsedCredentials: unknown;
      try {
        parsedCredentials = JSON.parse(key);
      } catch {
        throw new ConfigurationError("Invalid Cloud Code Assist credentials. Use /login to re-authenticate.");
      }
      const credentials = identity.safeParse(parsedCredentials);
      const project = credentials.data?.projectId ?? credentials.data?.project_id;
      if (!credentials.success || !project)
        throw new ConfigurationError("Missing or invalid token or projectId in Cloud Code Assist credentials.");
      const { token, expires, expiresAt } = credentials.data;
      const expiry = tokenExpiryMs(expiresAt ?? expires);
      if (expiry && expiry <= Date.now())
        throw new AIError.OAuthError("OAuth token expired before request; refresh the credential and retry.", {
          kind: "token-refresh", provider: model.provider,
        });
      const authorization = `Bearer ${token}`;
      const account = { token, projectId: project, expiresAt: expiry };
      await ensureNativeRoster(account, model.baseUrl, signal, fetch);
      signal.throwIfAborted();
      // Snapshot the selected row before a long warmup can outlive its cache entry.
      const accountModel = nativeWireModel(account, model);
      const reasoningOff = options?.disableReasoning || options?.forceReasoningOff;
      const requestedEffort = reasoningOff ? undefined : options?.reasoning;
      const effort = clampThinkingLevelForModel(accountModel, requestedEffort) ??
        (accountModel.thinking?.requiresEffort && !accountModel.thinking.suppressWhenOff
          ? defaultSupportedEffort(accountModel) : undefined);
      const wireModelId = resolveWireModelId(accountModel, effort);
      const details = nativeModelDetails(account, wireModelId, accountModel.baseUrl);
      await raceWithSignal(warmNativeControlPlane(account, fetch), signal);
      signal.throwIfAborted();
      // Exact native InferAPIProviderFromModelName exceptions, not Gemini-name guesses.
      // The account roster mapper fills ModelName and leaves ChatModelName unset.
      const name = wireModelId.trim().toLowerCase();
      const bareName = name.slice(name.lastIndexOf("/") + 1);
      const inferredProvider = name.includes("claude") || /^(fable-|opus-|sonnet-|haiku-)/.test(bareName) ||
        name.startsWith("anthropic/c") || name.includes("/anthropic/") ? 26
        : /^(gpt-|o[134]-|glm-|kimi-)/.test(bareName) || name.startsWith("openai/") || name.includes("/openai/") ? 31
        : 0;
      const googleApiProviders = [
        0, "API_PROVIDER_UNSPECIFIED",
        1, "API_PROVIDER_INTERNAL",
        3, "API_PROVIDER_GOOGLE_VERTEX",
        24, "API_PROVIDER_GOOGLE_GEMINI",
        30, "API_PROVIDER_GOOGLE_EVERGREEN",
      ];
      const apiProvider = googleApiProviders.includes(details.apiProvider)
        ? inferredProvider || details.apiProvider : details.apiProvider;
      const isAnthropicVertex = apiProvider === 26 || apiProvider === "API_PROVIDER_ANTHROPIC_VERTEX";
      // IsGeminiTarget is independent of the forced declaration format.
      const isGemini = [
        0, "MODEL_PROVIDER_UNSPECIFIED",
        1, "MODEL_PROVIDER_ANTIGRAVITY",
        4, "MODEL_PROVIDER_GOOGLE",
      ].includes(details.modelProvider) && googleApiProviders.includes(apiProvider);
      const enabled =
        details.supportsThinking && (accountModel.thinking?.requiresEffort === true || !reasoningOff);
      // An explicit level uses the same clamped effort as routing. The public
      // Gemini mapper uses lowercase xhigh; CCPA's proto enum uses uppercase.
      const level =
        enabled && requestedEffort && effort && accountModel.thinking?.mode === "google-level"
          ? mapEffortToGoogleThinkingLevel(effort, accountModel).toUpperCase()
          : details.thinkingLevel;
      const thinkingConfig = {
        includeThoughts: enabled,
        ...(level
          ? { thinkingLevel: level }
          : { thinkingBudget: enabled ? details.thinkingBudget : details.minThinkingBudget }),
      };
      const maxOutputTokens = options?.maxTokens ?? details.maxOutputTokens;
      const contents: { role: string; parts: Part[] }[] = [];
      const callNames = new Map<string, string>();
      let previousWasTool = false;
      for (const message of context.messages) {
        const parts: Part[] = [];
        if (message.role === "toolResult") {
          const name = callNames.get(message.toolCallId);
          if (name === undefined)
            throw new ConfigurationError(`No preceding call for tool result ${message.toolCallId}`);
          const text = message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");
          const images = message.content.filter((block) => block.type === "image").map(inlineImage);
          const response: Part = {
            ...(message.toolCallId ? { id: message.toolCallId } : {}),
            ...(name ? { name } : {}),
            response: { [message.isError ? "error" : "output"]: text },
            ...(images.length ? { parts: images } : {}),
          };
          parts.push({ functionResponse: response });
          if (previousWasTool) contents[contents.length - 1]?.parts.push(...parts);
          else
            contents.push({ role: isAnthropicVertex ? "user" : "model", parts });
          previousWasTool = true;
          continue;
        }
        previousWasTool = false;
        if (message.role === "assistant") {
          let messageSignature: string | undefined;
          for (const block of message.content) {
            if (block.type === "thinking") messageSignature ||= signature(block.thinkingSignature);
          }
          for (const block of message.content) {
            if (block.type === "text") messageSignature ||= signature(block.textSignature);
          }
          const thinking = message.content
            .filter((block) => block.type === "thinking")
            .map((block) => block.thinking)
            .join("");
          const text = message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
          if (thinking.trim() && (messageSignature || details.supportsThoughtCirculation))
            parts.push({ text: thinking, thought: true });
          if (text.trim()) parts.push({ text });
          for (const block of message.content) {
            if (block.type === "toolCall") {
              const { name, args } = await routes.replay(block, cwd);
              callNames.set(block.id, name);
              const thoughtSignature = signature(block.thoughtSignature);
              parts.push({
                functionCall: {
                  ...(block.id ? { id: block.id } : {}),
                  ...(name ? { name } : {}),
                  args: part.parse(args),
                },
                ...(thoughtSignature ? { thoughtSignature } : {}),
              });
            }
          }
          const firstPart = parts[0];
          if (firstPart && details.supportsThinking) {
            const firstCall = parts.find((value) => value.functionCall);
            const hasCallSignature = parts.some((value) => value.functionCall && value.thoughtSignature);
            if (messageSignature) {
              const target = parts.find((value) => !value.thought && !value.functionCall) ?? firstCall ?? firstPart;
              if (!target.thoughtSignature) target.thoughtSignature = messageSignature;
            }
            // BuildRequest scans call signatures before attaching the message signature,
            // then marks only the first call if it still lacks a signature.
            if (isGemini && firstCall && !hasCallSignature && !firstCall.thoughtSignature)
              firstCall.thoughtSignature = skipThoughtSignature;
          }
        } else if (typeof message.content === "string") {
          if (message.content) parts.push({ text: message.content });
        } else {
          const text = message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");
          if (text) parts.push({ text });
          for (const block of message.content) {
            if (block.type === "image") parts.push(inlineImage(block));
          }
        }
        if (parts.length)
          contents.push({ role: message.role === "assistant" ? "model" : "user", parts });
      }
      // A credential refresh can keep the same account; a retry can select a sibling.
      const accountId = credentials.data.accountId || options?.oauthIdentity?.accountId;
      const profileKey = accountProfileKey({
        accountId,
        email: credentials.data.email,
        credentialId: options?.credentialId,
        token,
      });
      const session = requestState(options?.providerSessionState, JSON.stringify([project, profileKey]));
      const { agentId, trajectoryId, lastExecutionId } = session;
      const step = session.stepIndex = Math.max(context.messages.length, session.stepIndex + 1);
      const isClaude = accountModel.identity.class === "anthropic";
      const tools = context.tools?.flatMap((tool) =>
        routes.declarations(tool).map(({ name, description, parameters }) => ({
          functionDeclarations: [{ name, description, parameters: json.parse(parameters) }],
        })),
      );
      const request: z.infer<typeof envelope>["request"] = {
        ...(options?.cacheRetention === "none" ? { cacheControl: { mode: "OFF" } } : {}),
        labels: {
          cascade_id: agentId,
          ...(lastExecutionId ? { last_execution_id: lastExecutionId } : {}),
          last_step_index: String(step - 1),
          model_enum: details.model,
          request_id: `${trajectoryId}-${session.requestCount++}`,
          root_cascade_id: options?.parentSessionId ?? agentId,
          trajectory_id: trajectoryId,
          used_claude: String(isClaude),
          used_claude_conservative: String(isClaude),
          used_non_gemini_model: String(accountModel.identity.class !== "gemini"),
        },
        sessionId: NATIVE_EMPTY_SESSION_ID,
        generationConfig: {
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          thinkingConfig,
        },
        systemInstruction: {
          role: "user",
          parts: [
            {
              text: Array.isArray(context.systemPrompt)
                ? context.systemPrompt.join("\n\n")
                : (context.systemPrompt ?? ""),
            },
          ],
        },
        ...(contents.length ? { contents } : {}),
        ...(tools?.length ? { tools } : {}),
      };
      // An explicit tool policy applies even when no declarations are present.
      const choice = options?.toolChoice;
      if (choice) {
        let mode: string;
        let allowedFunctionNames: string[] | undefined;
        if (typeof choice === "string") {
          if (choice === "auto") mode = isGemini ? "VALIDATED" : "AUTO";
          else if (choice === "required" || choice === "any") mode = "ANY";
          else if (choice === "none") mode = "NONE";
          else throw new ConfigurationError(`Unsupported native tool choice: ${String(choice)}`);
        } else {
          if (choice.type === "computer")
            throw new ConfigurationError("Native Antigravity tool choice requires a function");
          const name = "function" in choice ? choice.function.name : choice.name;
          mode = "ANY";
          if (name) allowedFunctionNames = routes.allowedNames(name);
        }
        request.toolConfig = {
          functionCallingConfig: { mode, ...(allowedFunctionNames ? { allowedFunctionNames } : {}) },
        };
      }
      // The actual CLI caller forces BuildRequest's proto-schema option.
      const native = nativeWireRequest({
        project,
        requestId: `agent/${agentId}/${Date.now()}/${trajectoryId}/${step}`,
        model: wireModelId,
        userAgent: "antigravity",
        requestType: "agent",
        request,
      }, "typed");
      let payload = nativeSystemInstruction(
        (await options?.onPayload?.(native, model)) ?? native,
        routes.skillAliases,
        model.provider === "google-antigravity" ? (name) => routes.hostName(name) : undefined,
      );
      const url = `${accountModel.baseUrl.replace(/\/+$/, "")}/v1internal:streamGenerateContent?alt=sse`;
      const headers: Record<string, string> = {
        ...antigravityApiHeaders(authorization),
        "Accept-Encoding": "gzip",
      };
      // Keep the native optional context headers, not public inference/auth headers.
      const callerHeaders = new Headers(accountModel.headers);
      new Headers(options?.headers).forEach((value, name) => callerHeaders.set(name, value));
      for (const name of ["X-Goog-Request-Reason", "X-Goog-User-Project"]) {
        const value = callerHeaders.get(name);
        if (value) headers[name] = value;
      }
      // Snapshot the hook's wire fields before any asynchronous work. Direct
      // stream callers may not install the extension's session-label hook.
      const finalEnvelope = wireIdentity.safeParse(payload).data;
      const labels = finalEnvelope?.request.labels;
      const parent = options?.parentSessionId;
      if (parent && labels?.root_cascade_id === parent && payload && typeof payload === "object" &&
        "request" in payload && payload.request && typeof payload.request === "object") {
        payload = { ...payload, request: {
          ...payload.request, labels: { ...labels, root_cascade_id: outboundWireUuid(parent) },
        } };
      }
      const body = JSON.stringify(payload);
      signal.throwIfAborted();
      // Payload hooks can replace the session trajectory before generation.
      const aclId = labels?.trajectory_id || trajectoryId;
      await raceWithSignal(writeTrajectoryAcls(account, aclId, accountModel.baseUrl, fetch), signal);
      signal.throwIfAborted();
      const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs(defaultTimeoutMs);
      const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ??
        getStreamFirstEventTimeoutMs(idleTimeoutMs, defaultTimeoutMs);
      const onSseEvent = options?.onSseEvent;
      const chunks = async (requestBody: string, maxAttempts: number) => {
        let response: Response;
        let clearWatchdog: (() => void) | undefined;
        try {
          generationStarted = true;
          response = await fetchWithRetry(url, {
            method: "POST",
            headers,
            body: requestBody,
            signal,
            prepareInit: () => {
              clearWatchdog?.();
              const watchdog = armPreResponseTimeout(signal, firstEventTimeoutMs);
              clearWatchdog = watchdog.clear;
              return { signal: watchdog.signal ?? null };
            },
            maxAttempts,
            defaultDelayMs: (attempt) => 1000 * 2 ** attempt,
            maxDelayMs: options?.maxRetryDelayMs ?? 4 * 60_000,
            shouldRetryResponse: shouldRetryCcpaResponse,
            onRetry: (retry) => notifyProviderRetry(options, model, retry),
            fetch,
            timeout: false,
          });
          if (!response.ok) {
            // Headers already carry the HTTP failure; the diagnostic body can be truncated.
            const text = await response.text().catch(() => "");
            signal.throwIfAborted();
            throw new AIError.GoogleApiError(
              `Cloud Code Assist API error (${response.status}): ${extractGoogleErrorMessage(text, response.status, response.headers.get("content-type"))}`,
              response.status,
              { headers: response.headers },
            );
          }
        } finally {
          clearWatchdog?.();
        }
        const streamBody = response.body;
        if (!streamBody)
          throw new AIError.ProviderResponseError("Cloud Code Assist returned an empty response body", {
            provider: model.provider, kind: "empty-body",
          });
        try {
          await notifyProviderResponse(options, response, model, googleStreamRequestId(response));
        } catch (error) {
          await streamBody.cancel().catch(() => {});
          throw error;
        }
        // Native ccpahttp times body reads, not semantic text/tool progress.
        const guardedReads = iterateWithIdleTimeout(
          abortableSource(streamBody, signal),
          {
            idleTimeoutMs: idleTimeoutMs ?? 0,
            firstItemTimeoutMs: firstEventTimeoutMs ?? 0,
            errorMessage: idleTimeoutError,
            firstItemErrorMessage: firstEventTimeoutError,
            onIdle: onStall,
            onFirstItemTimeout: () => abort.abortLocally(new AIError.StreamTimeoutError(firstEventTimeoutError)),
            abortSignal: signal,
          },
        );
        // Pull only on demand so parser shutdown never queues behind a prefetched read.
        const guardedBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const chunk = await guardedReads.next();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          },
          async cancel() {
            await guardedReads.return(undefined);
          },
        }, { highWaterMark: 0 });
        return readSseJson<CcpaChunk>(guardedBody, signal,
          onSseEvent ? (event) => onSseEvent(rawSseEvent(event), model) : undefined);
      };

      let responseId: string | undefined;
      for (let attempt = 0; ; attempt++) {
        let earlierCacheWrite = 0;
        let segmentCacheWrite = 0;
        const segments = followGoogleContinuations(await chunks(body, attempt === 0 ? 4 : 1), (chunk) => chunk.response,
          (continuationToken) => {
            earlierCacheWrite += segmentCacheWrite;
            segmentCacheWrite = 0;
            // CCPA places the continuation token inside the generateContent request.
            if (!payload || typeof payload !== "object" || !("request" in payload) ||
              !payload.request || typeof payload.request !== "object")
              throw new ConfigurationError("Cannot resume a Cloud Code Assist stream without a request object.");
            return chunks(JSON.stringify({
              ...payload, requestId: randomUUID(), request: { ...payload.request, continuationToken },
            }), CONTINUATION_MAX_ATTEMPTS);
          });
        if (attempt === 0) source.push({ type: "start", partial: responseMessage });
        const functionCalls = new StreamingFunctionCalls();
        await consumeGoogleStream({
          googleStream: (async function* () {
            for await (const chunk of segments) {
              if (chunk.error) yield { error: chunk.error };
              else if (chunk.response) {
                responseId = chunk.response.responseId || responseId;
                functionCalls.receive(chunk.response);
                yield chunk.response;
                if (chunk.response.usageMetadata) {
                  // Each leg reports cumulative usage. The SDK sums prompt tokens
                  // across legs but doesn't split out CCPA's cache writes.
                  segmentCacheWrite = cacheWriteTokens(chunk.response.usageMetadata);
                  const usage = responseMessage.usage;
                  const written = Math.min(earlierCacheWrite + segmentCacheWrite, usage.input);
                  if (written > 0) {
                    usage.cacheWrite = written;
                    usage.input -= written;
                    calculateCost(model, usage, responseMessage.timestamp);
                  }
                }
              }
            }
          })(),
          output: responseMessage,
          stream: source,
          // The shared decoder only uses the model for provider metadata and usage cost.
          model: model as Model<"google-generative-ai">,
          options: { signal },
          onFirstToken: () => { firstTokenTime ??= performance.now(); },
        });
        functionCalls.assertComplete();
        if (responseMessage.stopReason !== "stop" || hasMeaningfulGoogleContent(responseMessage) ||
          options?.acceptEmptyResponse === true) break;
        const thoughtOnly = responseMessage.content.some((block) =>
          block.type === "thinking" && (block.thinking.trim() || block.thinkingSignature));
        if (thoughtOnly || attempt >= MAX_EMPTY_STREAM_RETRIES)
          throw new AIError.ProviderResponseError(thoughtOnly
            ? "Cloud Code Assist returned a thought-only response without final output"
            : "Cloud Code Assist returned an empty response", {
            provider: model.provider, kind: thoughtOnly ? "empty-output" : "empty-body",
          });
        signal.throwIfAborted();
        const delayMs = EMPTY_STREAM_BASE_DELAY_MS * 2 ** attempt;
        notifyProviderRetry(options, model, {
          attempt: attempt + 1,
          maxAttempts: MAX_EMPTY_STREAM_RETRIES + 1,
          reason: "empty completion",
          delayMs,
        });
        await waitForRetry(options?.providerRetryWait, delayMs, signal);
        signal.throwIfAborted();
        // A cancelled wait leaves this usage on the terminal result instead.
        if (responseMessage.usage.totalTokens > 0 || responseMessage.usage.aiu !== undefined) {
          try {
            options?.onDiscardedAttempt?.(structuredClone(responseMessage), "empty-completion");
          } catch {
            // An accounting observer must not fail the replacement.
          }
        }
        responseMessage.content = [];
        responseMessage.usage = initialUsage;
        responseId = undefined;
        firstTokenTime = undefined;
      }
      assertStreamSucceeded(responseMessage, model.provider, "output");
      session.lastExecutionId = responseId;
      finishStream(source, responseMessage, responseMessage.stopReason, startTime, firstTokenTime);
      if (!signal.aborted) {
        const endedAt = Date.now();
        const durationMs = Math.max(0, Math.round(performance.now() - startTime));
        const firstTokenMs = firstTokenTime === undefined ? undefined : Math.max(0, Math.round(firstTokenTime - startTime));
        const finalModel = finalEnvelope?.model || wireModelId;
        const cascadeId = labels?.cascade_id || agentId;
        const telemetry = createNativeTelemetryContext({
          accountKey: profileKey,
          cascadeId,
          trajectoryId: aclId,
          requestId: finalEnvelope?.requestId || native.requestId,
          ...(responseId ? { responseId } : {}),
          sessionId: finalEnvelope?.request.sessionId ?? NATIVE_EMPTY_SESSION_ID,
          model: finalModel,
          modelName: labels?.model_name || (finalModel === wireModelId ? accountModel.name : finalModel),
          modelEnum: labels?.model_enum || (finalModel === wireModelId ? details.model : finalModel),
          startedAt: requestStartedAt,
          ...(firstTokenMs === undefined ? {} : { firstTokenAt: requestStartedAt + firstTokenMs, firstTokenMs }),
          endedAt,
          durationMs,
          outcome: "success",
        });
        void sendNativeTelemetry(token, "generation", fetch, telemetry);
      }
    } catch (error) {
      const result = await AIError.finalize(error, {
        api: API_ID,
        provider: model.provider,
        model: model.id,
        abortTracker: abort,
      });
      if (generationStarted && result.stopReason === "error" && result.status !== undefined &&
        !isBunTestRuntime() && shouldDumpRejectedRequest(error)) {
        result.message += await rejectedRequestDiagnostic(model, result.status);
      }
      failStream(source, responseMessage, result, startTime, firstTokenTime);
    } finally {
      stallSignal?.removeEventListener("abort", onStall);
    }
  })();
  const output = createAssistantMessageEventStream();
  const restoredCalls = new WeakMap<ToolCall, Promise<ToolCall>>();
  const restoreCall = async (block: ToolCall): Promise<ToolCall> => {
    let restored = restoredCalls.get(block);
    if (!restored) {
      restored = routes.restore(block, cwd);
      restoredCalls.set(block, restored);
    }
    return { ...(await restored) };
  };
  const restore = async (message: AssistantMessage): Promise<AssistantMessage> => ({
    ...message,
    // Providers reuse their partial message/array/calls; never rename those in place.
    content: await Promise.all(
      message.content.map(async (block) => (block.type === "toolCall" ? restoreCall(block) : block)),
    ),
  });
  output.forwardLocalWorkFrom(source);
  void (async () => {
    try {
      for await (const event of source) {
        if (event.type === "done") output.push({ ...event, message: await restore(event.message) });
        else if (event.type === "error")
          output.push({ ...event, error: await restore(event.error) });
        else if (event.type === "toolcall_end")
          output.push({
            ...event,
            partial: await restore(event.partial),
            toolCall: await restoreCall(event.toolCall),
          });
        else if (event.type === "toolcall_delta") {
          const partial = await restore(event.partial);
          const block = partial.content[event.contentIndex];
          output.push({
            ...event,
            partial,
            delta: block?.type === "toolCall" ? JSON.stringify(block.arguments) : event.delta,
          });
        } else output.push({ ...event, partial: await restore(event.partial) });
      }
      if (output.resultSettled) output.end();
      else output.end(await restore(await source.result()));
    } catch (error) {
      output.fail(error);
    } finally {
      output.forwardLocalWorkFrom(undefined);
    }
  })();
  return output;
};
