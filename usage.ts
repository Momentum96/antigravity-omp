import type { UsageLimit, UsageProvider } from "@oh-my-pi/pi-ai";
import { GoogleApiError } from "@oh-my-pi/pi-ai/error";
import { z } from "zod";
import { antigravityUserAgent, CCPA_ENDPOINT, PROVIDER_ID } from "./auth";
import { antigravityFetch } from "./transport";

const bucketSchema = z.object({
  bucketId: z.string().min(1).optional(),
  displayName: z.string().min(1).optional(),
  window: z.string().min(1).optional(),
  remainingFraction: z.number().min(0).max(1).optional(),
  remainingAmount: z.union([z.string().regex(/^\d+$/), z.int().nonnegative()]).optional(),
  resetTime: z.iso.datetime({ offset: true }).optional(),
  disabled: z.boolean().optional(),
});

const summarySchema = z.object({
  buckets: z.array(z.unknown()).optional(),
  groups: z.array(z.object({
    displayName: z.string().optional(),
    buckets: z.array(z.unknown()).optional(),
  })).optional(),
});

export const antigravityUsage: UsageProvider = {
  id: PROVIDER_ID,
  cacheVersion: 1,
  async fetchUsage({ credential, signal }, { onRateLimit }) {
    const { type, accessToken, projectId, accountId, email } = credential;
    if (type !== "oauth" || !accessToken || !projectId) return null;

    // Use the existing native CCPA transport even when OMP captured fetch
    // before loading extensions, as it does for the standalone usage command.
    const response = await antigravityFetch(`${CCPA_ENDPOINT}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": antigravityUserAgent(),
      },
      body: JSON.stringify({ project: projectId }),
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      if (response.status === 429) onRateLimit?.(response.headers.get("retry-after"));
      await response.body?.cancel();
      throw new GoogleApiError(`Antigravity quota lookup failed: HTTP ${response.status}.`, response.status);
    }

    const summary = summarySchema.parse(await response.json());
    const limits = new Map<string, UsageLimit>();
    const scope = { provider: PROVIDER_ID, projectId, ...(accountId ? { accountId } : {}) };
    function addBucket(raw: unknown, group?: string) {
      const parsed = bucketSchema.safeParse(raw);
      if (!parsed.success || parsed.data.disabled) return;
      const { bucketId, displayName, window, remainingFraction, remainingAmount, resetTime } = parsed.data;
      const name = displayName ?? bucketId;
      if (!name || (remainingFraction === undefined && remainingAmount === undefined && !resetTime)) return;

      const label = group && group !== name ? `${group}: ${name}` : name;
      const id = bucketId ?? label;
      if (limits.has(id)) return;
      const remaining = remainingAmount === undefined ? undefined : Number(remainingAmount);
      limits.set(id, {
        id,
        // OMP combines notes across accounts and cannot render an unknown unit.
        label: remainingFraction === undefined && remainingAmount !== undefined
          ? `${label} (${remainingAmount} remaining)`
          : label,
        scope,
        ...(window || resetTime ? { window: {
          id: window ?? id,
          label: window ?? "",
          ...(resetTime ? { resetsAt: Date.parse(resetTime) } : {}),
        } } : {}),
        amount: remainingFraction === undefined
          ? { unit: "unknown", ...(remaining !== undefined && Number.isSafeInteger(remaining) ? { remaining } : {}) }
          : { unit: "percent", usedFraction: 1 - remainingFraction, remainingFraction },
      });
    }
    // Prefer grouped labels when the backend repeats a bucket in both lists.
    for (const group of summary.groups ?? []) {
      for (const bucket of group.buckets ?? []) addBucket(bucket, group.displayName);
    }
    for (const bucket of summary.buckets ?? []) addBucket(bucket);

    // A successful empty summary replaces the cached report; null retains it.
    return {
      provider: PROVIDER_ID,
      fetchedAt: Date.now(),
      limits: [...limits.values()],
      metadata: { projectId, ...(accountId ? { accountId } : {}), ...(email ? { email } : {}) },
    };
  },
};
