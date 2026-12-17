import { ConfigurationError, GoogleApiError } from "@oh-my-pi/pi-ai/error";
import { extractGoogleErrorMessage } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { collapseVariants, type EffortVariantFamily } from "@oh-my-pi/pi-catalog/compat/collapse";
import { THINKING_EFFORTS, type Effort } from "@oh-my-pi/pi-catalog/effort";
import { z } from "zod";
import { antigravityApiHeaders, CCPA_ENDPOINT, PROVIDER_ID } from "./auth";
import { scheduleExpiry } from "./native-config-store";

// ModelDetails -> ModelInfo, agy 1.5.27 at 0x101096e10. Keep the native
// providers distinct from the host's display/routing identity.
const modelDetails = z.object({
  model: z.string(),
  apiProvider: z.union([z.string(), z.number()]).default(0),
  modelProvider: z.union([z.string(), z.number()]).default(0),
  maxOutputTokens: z.number().default(0),
  supportsThinking: z.boolean().default(false),
  supportsThoughtCirculation: z.boolean().default(false),
  thinkingBudget: z.number().default(0),
  minThinkingBudget: z.number().default(0),
  thinkingLevel: z.number().default(0),
});
const modelRoster = z.object({
  models: z.record(z.string(), z.unknown()),
  imageGenerationModelIds: z.array(z.string()).optional(),
});
const catalogFields = modelDetails.extend({
  displayName: z.string().optional(),
  maxTokens: z.number().optional(),
  supportsImages: z.boolean().optional(),
  isInternal: z.boolean().optional(),
  disabled: z.boolean().optional(),
});
const inaccessible: Readonly<Record<string, true>> = {
  chat_20706: true,
  chat_23310: true,
  "gemini-2.5-pro": true,
  "gemini-4-hydrogen-sonar": true,
};
export interface NativeModelSpec extends ModelSpec {
  contextWindow: number;
  maxTokens: number;
}
interface Roster {
  rows: Record<string, unknown>;
  models?: ReadonlyMap<string, NativeModelSpec>;
  cancelExpiry?: () => void;
}
const rosters = new Map<string, Roster>();
let discoveryLifetime = new AbortController();

function rosterEndpoint(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function rosterKey(credentials: RosterCredentials, baseUrl: string): string {
  return JSON.stringify([credentials.token, credentials.projectId, rosterEndpoint(baseUrl)]);
}

type Tier = Effort | "off";
const budgetEfforts = THINKING_EFFORTS.filter((effort) =>
  effort === "minimal" || effort === "low" || effort === "medium" || effort === "high");

// The logical ids were public selectors before direct CCPA left the SDK. These
// are their reviewed wire aliases, not a model catalog or a classifier. The
// generic collapse requires a live member before a family can be published.
function tiers(
  id: string,
  name: string,
  mode: "google-level" | "budget",
  suffixes: readonly Effort[],
  extra: readonly string[] = [],
) {
  return {
    id,
    name,
    members: [...suffixes.map((effort) => `${id}-${effort}`), ...extra],
    routing: Object.fromEntries(suffixes.map((effort) => [effort, `${id}-${effort}`])),
    thinking: { mode, efforts: suffixes, requiresEffort: true },
  } satisfies EffortVariantFamily;
}

function fixed(
  id: string,
  name: string,
  members: readonly string[],
  routing: Partial<Record<Tier, string>> = {},
  options: Partial<Pick<EffortVariantFamily, "retiredMembers" | "suppressWhenOff" | "thinking">> = {},
): EffortVariantFamily {
  return { id, name, members, routing, thinking: { mode: "budget", efforts: budgetEfforts }, ...options };
}

function thinkingPair(id: string, name: string): EffortVariantFamily {
  const thinking = `${id}-thinking`;
  return fixed(id, name, [id, thinking], {
    off: id, minimal: thinking, low: thinking, medium: thinking, high: thinking,
  });
}

const threeTiers = budgetEfforts.filter((effort) => effort !== "minimal");
const fourTiers = [...threeTiers, ...THINKING_EFFORTS.filter((effort) => effort === "xhigh")];
const hydrogenId = "gemini-4-hydrogen";
const hydrogen = tiers(hydrogenId, "Gemini 4 Hydrogen", "google-level", fourTiers,
  [`${hydrogenId}-tiered-high`, `${hydrogenId}-tiered-xhigh`]);
const families = [
  tiers("gemini-4-argon", "Gemini 4 Argon", "google-level", threeTiers),
  tiers("gemini-4-carbon", "Gemini 4 Carbon", "google-level", threeTiers),
  tiers("gemini-4-neon", "Gemini 4 Neon", "google-level", fourTiers),
  fixed("gemini-3.5-flash", "Gemini 3.5 Flash",
    ["gemini-3.5-flash-extra-low", "gemini-3.5-flash-low", "gemini-3-flash-agent"], {
      off: "gemini-3.5-flash-extra-low", minimal: "gemini-3.5-flash-extra-low", low: "gemini-3.5-flash-extra-low",
      medium: "gemini-3.5-flash-low", high: "gemini-3-flash-agent",
    }, {
      suppressWhenOff: true,
      thinking: { mode: "budget", efforts: budgetEfforts, effortBudgets: { minimal: 1000, low: 1000, medium: 4000, high: 10000 } },
    }),
  fixed("gemini-3.1-pro", "Gemini 3.1 Pro",
    ["gemini-3.1-pro-low", "gemini-pro-agent", "gemini-3.1-pro-high"],
    { off: "gemini-3.1-pro-low", low: "gemini-3.1-pro-low", high: "gemini-pro-agent" },
    {
      retiredMembers: ["gemini-3.1-pro-high"],
      suppressWhenOff: true,
      thinking: { mode: "budget", efforts: threeTiers.filter((effort) => effort !== "medium"), effortBudgets: { low: 1001, high: 10001 } },
    }),
  {
    id: "gemini-3-pro", name: "Gemini 3 Pro", members: ["gemini-3-pro-low", "gemini-3-pro-high"],
    routing: { off: "gemini-3-pro-low", low: "gemini-3-pro-low", high: "gemini-3-pro-high" },
    thinking: { mode: "google-level", efforts: threeTiers.filter((effort) => effort !== "medium") }, suppressWhenOff: true,
  } satisfies EffortVariantFamily,
  fixed("gpt-oss-120b", "GPT-OSS 120B", ["gpt-oss-120b-medium"]),
  tiers("claude-opus-5-5", "Claude Opus 5.5", "budget", threeTiers),
  tiers("claude-sonnet-5-5", "Claude Sonnet 5.5", "budget", threeTiers),
  fixed("claude-sonnet-4-6", "Claude Sonnet 4.6", ["claude-sonnet-4-6", "claude-sonnet-4-6-thinking"],
    {}, { retiredMembers: ["claude-sonnet-4-6-thinking"] }),
  fixed("claude-opus-4-6", "Claude Opus 4.6", ["claude-opus-4-6-thinking", "claude-opus-4-6"],
    {}, { retiredMembers: ["claude-opus-4-6"] }),
  thinkingPair("claude-sonnet-4-5", "Claude Sonnet 4.5"),
  thinkingPair("claude-opus-4-5", "Claude Opus 4.5"),
  thinkingPair("gemini-2.5-flash", "Gemini 2.5 Flash"),
];

function projectRoster(roster: z.infer<typeof modelRoster>, baseUrl: string): NativeModelSpec[] {
  const imageOutputs = new Set(roster.imageGenerationModelIds);
  const raw = Object.entries(roster.models).flatMap(([id, value]): NativeModelSpec[] => {
    const row = catalogFields.safeParse(value);
    if (!row.success || row.data.disabled || row.data.isInternal || imageOutputs.has(id) || Object.hasOwn(inaccessible, id)) return [];
    return [{
      provider: PROVIDER_ID,
      api: "antigravity-cli",
      id,
      name: row.data.displayName || id,
      baseUrl,
      reasoning: row.data.supportsThinking,
      input: row.data.supportsImages ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: row.data.maxTokens && row.data.maxTokens > 0 ? row.data.maxTokens : 200000,
      maxTokens: row.data.maxOutputTokens > 0 ? row.data.maxOutputTokens : 64000,
    }];
  });
  const live = new Set(raw.map(({ id }) => id));
  const hydrogenFamily = {
    ...hydrogen,
    routing: {
      ...hydrogen.routing,
      high: live.has(`${hydrogenId}-high`) ? `${hydrogenId}-high` : `${hydrogenId}-tiered-high`,
      xhigh: live.has(`${hydrogenId}-xhigh`) ? `${hydrogenId}-xhigh` : `${hydrogenId}-tiered-xhigh`,
    },
  };
  const flashFamilies = new Map<string, EffortVariantFamily>();
  for (const { id } of raw) {
    const [, revision, major, minor] = /^gemini-((\d+)\.(\d+))-flash-(?:low|medium|high|tiered)$/.exec(id) ?? [];
    if (Number(major) < 3 || (major === "3" && Number(minor) < 6)) continue;
    if (!revision || flashFamilies.has(revision)) continue;
    const base = `gemini-${revision}-flash`;
    const family = tiers(base, `Gemini ${revision} Flash`, "google-level", threeTiers, [`${base}-tiered`]);
    flashFamilies.set(revision, {
      ...family,
      routing: { ...family.routing, minimal: `${base}-low` },
      thinking: { mode: "google-level", efforts: budgetEfforts, requiresEffort: true },
    });
  }
  return collapseVariants(raw, { table: { families: [...families, hydrogenFamily, ...flashFamilies.values()] } })
    .map((model) => {
      const thinking = model.thinking;
      if (!thinking?.effortRouting || !thinking.efforts) return model;
      const efforts = thinking.efforts.filter((effort) => thinking.effortRouting?.[effort] !== undefined);
      return efforts.length ? { ...model, thinking: { ...thinking, efforts } } : model;
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function cacheRoster(key: string, roster: Roster, expiresAt: number | undefined): void {
  const previous = rosters.get(key);
  if (expiresAt) {
    previous?.cancelExpiry?.();
    roster.cancelExpiry = scheduleExpiry(expiresAt, () => rosters.delete(key));
  } else if (previous?.cancelExpiry) roster.cancelExpiry = previous.cancelExpiry;
  rosters.set(key, roster);
}

export function rememberNativeModels(credentials: RosterCredentials, body: unknown, baseUrl = CCPA_ENDPOINT): void {
  cacheRoster(rosterKey(credentials, baseUrl), { rows: modelRoster.parse(body).models }, credentials.expiresAt);
}

export function nativeModelDetails(
  credentials: RosterCredentials,
  id: string,
  baseUrl = CCPA_ENDPOINT,
): z.infer<typeof modelDetails> {
  const row = rosters.get(rosterKey(credentials, baseUrl))?.rows[id];
  if (row === undefined)
    throw new ConfigurationError(
      `Native Antigravity metadata for ${id} is unavailable. Refresh the account model roster before generation.`,
    );
  return modelDetails.parse(row);
}

export function nativeWireModel(credentials: RosterCredentials, model: Model): Model {
  const roster = rosters.get(rosterKey(credentials, model.baseUrl))?.models;
  if (!roster) return model;
  const row = roster.get(model.id);
  if (!row) throw new ConfigurationError(`This Antigravity account does not advertise ${model.id}.`);
  const { requestModelId: _defaultWire, thinking: _defaultThinking, ...source } = model;
  return {
    ...source,
    reasoning: row.reasoning ?? false,
    ...(row.requestModelId ? { requestModelId: row.requestModelId } : {}),
    ...(row.thinking ? { thinking: row.thinking } : {}),
  };
}

interface RosterCredentials {
  token: string;
  projectId?: string | undefined;
  expiresAt?: number | undefined;
}
async function fetchRoster(
  credentials: RosterCredentials,
  baseUrl: string,
  signal?: AbortSignal,
  fetcher: FetchImpl = fetch,
) {
  const authorization = `Bearer ${credentials.token}`;
  const key = rosterKey(credentials, baseUrl);
  const cancellation = signal ? AbortSignal.any([discoveryLifetime.signal, signal]) : discoveryLifetime.signal;
  const requestSignal = AbortSignal.any([cancellation, AbortSignal.timeout(10_000)]);
  const headers = antigravityApiHeaders(authorization);
  requestSignal.throwIfAborted();
  const response = await fetcher(`${rosterEndpoint(baseUrl)}/v1internal:fetchAvailableModels`, {
    method: "POST",
    headers,
    body: JSON.stringify(credentials.projectId ? { project: credentials.projectId } : {}),
    signal: requestSignal,
  });
  if (!response.ok) {
    const message = `Antigravity account model discovery failed: HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      rosters.get(key)?.cancelExpiry?.();
      rosters.delete(key);
      const text = await response.text().catch(() => "");
      // A diagnostic timeout does not supersede the auth status already received.
      cancellation.throwIfAborted();
      const detail = extractGoogleErrorMessage(text, response.status, response.headers.get("content-type"));
      throw new GoogleApiError(`${message}: ${detail}`, response.status, { headers: response.headers });
    }
    await response.body?.cancel();
    throw new ConfigurationError(`${message}.`);
  }
  const roster = modelRoster.parse(await response.json());
  requestSignal.throwIfAborted();
  const models = projectRoster(roster, baseUrl);
  cacheRoster(key, { rows: roster.models, models: new Map(models.map((row) => [row.id, row])) }, credentials.expiresAt);
  return models;
}

export async function discoverNativeModels(credentials: RosterCredentials): Promise<NativeModelSpec[]> {
  try {
    return await fetchRoster(credentials, CCPA_ENDPOINT);
  } catch (error) {
    if (error instanceof GoogleApiError && (error.status === 401 || error.status === 403)) return [];
    throw error;
  }
}

export async function ensureNativeRoster(
  credentials: RosterCredentials,
  baseUrl: string,
  signal?: AbortSignal,
  fetcher: FetchImpl = fetch,
): Promise<void> {
  const key = rosterKey(credentials, baseUrl);
  const roster = rosters.get(key);
  if (roster) {
    if (credentials.expiresAt && !roster.cancelExpiry) cacheRoster(key, roster, credentials.expiresAt);
    return;
  }
  await fetchRoster(credentials, baseUrl, signal, fetcher);
}

export function clearNativeModels(): void {
  discoveryLifetime.abort();
  discoveryLifetime = new AbortController();
  for (const roster of rosters.values()) roster.cancelExpiry?.();
  rosters.clear();
}
