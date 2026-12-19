import { ConfigurationError, GoogleApiError } from "@oh-my-pi/pi-ai/error";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { collapseVariants, type EffortVariantFamily } from "@oh-my-pi/pi-catalog/compat/collapse";
import { THINKING_EFFORTS, type Effort } from "@oh-my-pi/pi-catalog/effort";
import { z } from "zod";
import { antigravityApiHeaders, CCPA_ENDPOINT, PROVIDER_ID } from "./auth";
import { googleErrorMessage } from "./google-error";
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
  groupedModels: z.record(z.string(), z.unknown()).optional(),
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

// Non-standard legacy routes and retired selectors cannot be derived from suffixes.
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
const families = [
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
  fixed("claude-sonnet-4-6", "Claude Sonnet 4.6", ["claude-sonnet-4-6", "claude-sonnet-4-6-thinking"],
    {}, { retiredMembers: ["claude-sonnet-4-6-thinking"] }),
  fixed("claude-opus-4-6", "Claude Opus 4.6", ["claude-opus-4-6-thinking", "claude-opus-4-6"],
    {}, { retiredMembers: ["claude-opus-4-6"] }),
  thinkingPair("claude-sonnet-4-5", "Claude Sonnet 4.5"),
  thinkingPair("claude-opus-4-5", "Claude Opus 4.5"),
  thinkingPair("gemini-2.5-flash", "Gemini 2.5 Flash"),
];
const fixedIds = new Set(families.flatMap(({ id, members }) => [id, ...members]));

// Prefer the server's variant list. Older rosters can omit it even when the
// account exposes only one effort or only a tiered equivalent.
const variantGroup = z.object({
  displayName: z.string().optional(),
  supportedThinkingLevels: z.array(z.object({ thinkingSuffix: z.string() })),
  defaultThinkingSuffix: z.string().optional(),
});

function effortFamilies(raw: NativeModelSpec[], groups: Record<string, unknown>): EffortVariantFamily[] {
  const live = new Map(raw.map((row) => [row.id, row]));
  const bases = new Set(Object.keys(groups));
  for (const row of raw) {
    if (!row.reasoning || !/^(gemini|claude)-/.test(row.id)) continue;
    const end = row.id.lastIndexOf("-");
    const suffix = row.id.slice(end + 1);
    if (suffix === "tiered" || THINKING_EFFORTS.some((effort) => effort === suffix)) {
      bases.add(row.id.slice(0, end).replace(/-tiered$/, ""));
    }
  }

  const result: EffortVariantFamily[] = [];
  for (const id of bases) {
    if (!id || live.has(id) || fixedIds.has(id)) continue;
    const group = variantGroup.safeParse(groups[id]).data;
    const supported = group?.supportedThinkingLevels.map(({ thinkingSuffix }) => thinkingSuffix);
    const routing: Partial<Record<Effort, string>> = {};
    const members: string[] = [];
    for (const effort of THINKING_EFFORTS) {
      if (supported && !supported.includes(effort)) continue;
      const candidates = [`${id}-${effort}`, `${id}-tiered-${effort}`].filter((key) => live.get(key)?.reasoning);
      // Prefer the direct member but consume its tiered duplicate as well.
      if (candidates[0]) routing[effort] = candidates[0];
      members.push(...candidates);
    }
    // Legacy Flash has one extra shared route and a minimal alias for low.
    const flash = /^gemini-(\d+)\.(\d+)-flash$/.exec(id);
    const legacyFlash = !group && flash && (Number(flash[1]) > 3 || (flash[1] === "3" && Number(flash[2]) >= 6));
    if (legacyFlash) {
      const shared = id + "-tiered";
      if (live.get(shared)?.reasoning) members.push(shared);
      if (routing.low && !routing.minimal) routing.minimal = routing.low;
    }
    const first = members[0] ? live.get(members[0]) : undefined;
    if (!first) continue;
    const efforts = THINKING_EFFORTS.filter((effort) => routing[effort] !== undefined);
    const selected = efforts.find((effort) => effort === group?.defaultThinkingSuffix);
    const defaultMember = selected && routing[selected];
    const fallbackName = flash ? `Gemini ${flash[1]}.${flash[2]} Flash` : id;
    const display = first.name === first.id ? fallbackName : first.name.replace(/\s*\((?:minimal|low|medium|high|xhigh|extra high|max)\)$/i, "");
    result.push({
      id, name: group?.displayName || display, members, routing,
      ...(defaultMember ? { defaultMember } : {}),
      thinking: {
        mode: id.startsWith("claude-") ? "budget" : "google-level",
        efforts: efforts.length ? efforts : budgetEfforts,
        requiresEffort: true,
      },
    });
  }
  return result;
}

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
  const discovered = effortFamilies(raw, roster.groupedModels ?? {});
  return collapseVariants(raw, { table: { families: [...families, ...discovered] } })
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
      const detail = googleErrorMessage(text, response);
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
