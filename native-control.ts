import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { z } from "zod";
import { antigravityApiHeaders, CCPA_ENDPOINT } from "./auth";
import { clearNativeRequestConfig, scheduleExpiry, setNativeGzipMinimum } from "./native-config-store";

export interface NativeControlCredentials {
  token: string;
  projectId?: string | undefined;
  expiresAt?: number | undefined;
}

export interface NativeControlEvent {
  readonly name: string;
  readonly timeMs: number;
}

interface ControlClient {
  readonly authorization: string;
  readonly fetcher: FetchImpl;
  readonly signal: AbortSignal;
  readonly onEvent?: ((event: NativeControlEvent) => void) | undefined;
}

export interface NativeRuntime {
  cancelExpiry?: () => void;
  readonly fetcher: FetchImpl;
  gzipMinimum: number;
  tier?: string;
  region?: string;
  ready?: Promise<void>;
  readonly acls: Map<string, Promise<void>>;
  readonly signal: AbortSignal;
}

const runtimes = new Map<string, NativeRuntime>();
let controlLifetime = new AbortController();

const tier = z.object({ id: z.string().min(1) }).optional().catch(undefined);
const accountStatus = z.object({ paidTier: tier, currentTier: tier });
const userInfo = z.object({ regionCode: z.string().min(1) });
const experiments = z.object({ flags: z.array(z.unknown()) });
const config = z.object({ experimentConfig: z.object({ experimentFlags: z.array(z.unknown()) }) });
const gzipFlag = z.object({
  name: z.literal("gzip-request-min-bytes"),
  intValue: z.union([z.string().regex(/^\d+$/).transform(Number), z.number()]).pipe(z.int().nonnegative()),
});

function authorizationOf(token: string): string {
  return `Bearer ${token}`;
}

function aicodeEndpoint(): string {
  return (process.env.AICODE_ENDPOINT_URL?.trim() || "https://aicode.googleapis.com").replace(/\/+$/, "");
}

async function requestJson(
  client: ControlClient,
  endpoint: string,
  operation: string,
  init: RequestInit,
): Promise<unknown> {
  if (client.signal.aborted) return undefined;
  const signal = AbortSignal.any([client.signal, AbortSignal.timeout(10_000)]);
  const name = operation.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  client.onEvent?.({ name: `${name}_start`, timeMs: Date.now() });
  try {
    const response = await client.fetcher(`${endpoint}:${operation}`, { ...init, signal });
    if (!response.ok || operation === "writeTrajectoryAcls") {
      // The ACL acknowledgement is the HTTP status, including an empty 204.
      await response.body?.cancel();
      return response.ok || undefined;
    }
    return await response.json();
  } catch {
    // A failed optional control must not prevent discovery or generation.
    return undefined;
  } finally {
    client.onEvent?.({ name: `${name}_done`, timeMs: Date.now() });
  }
}

function gzipMinimumFromFlags(flags: readonly unknown[] | undefined): number | undefined {
  for (const raw of flags ?? []) {
    const flag = gzipFlag.safeParse(raw);
    if (flag.success) return flag.data.intValue;
  }
  return undefined;
}

async function fetchConfig(client: ControlClient): Promise<number | undefined> {
  const response = await requestJson(client, `${aicodeEndpoint()}/v1alpha`, "fetchConfig", {
    method: "GET",
    headers: antigravityApiHeaders(client.authorization, false),
  });
  return gzipMinimumFromFlags(config.safeParse(response).data?.experimentConfig.experimentFlags);
}

function postControl(
  client: ControlClient,
  operation: string,
  body: Record<string, unknown>,
  baseUrl = CCPA_ENDPOINT,
): Promise<unknown> {
  return requestJson(client, `${baseUrl}/v1internal`, operation, {
    method: "POST",
    headers: antigravityApiHeaders(client.authorization),
    body: JSON.stringify(body),
  });
}

/**
 * Warm the control-plane requests observed from the native CLI and capture the
 * config gzip threshold used for generation request compression.
 */
export function warmNativeControlPlane(
  credentials: NativeControlCredentials,
  fetcher: FetchImpl = fetch,
  onEvent?: (event: NativeControlEvent) => void,
): Promise<void> {
  const authorization = authorizationOf(credentials.token);
  let runtime = runtimes.get(authorization);
  if (!runtime) {
    runtime = { fetcher, gzipMinimum: 0, acls: new Map(), signal: controlLifetime.signal };
    runtimes.set(authorization, runtime);
  }
  if (credentials.expiresAt && !runtime.cancelExpiry) {
    runtime.cancelExpiry = scheduleExpiry(credentials.expiresAt, () => {
      runtimes.delete(authorization);
      setNativeGzipMinimum(authorization, 0);
    });
  }
  if (runtime.ready) return runtime.ready;
  const project = credentials.projectId;
  if (!project) return Promise.resolve();
  const client = { authorization, fetcher, signal: runtime.signal, onEvent };
  runtime.ready = Promise.resolve().then(async () => {
    const status = await postControl(client, "loadCodeAssist", {
      metadata: { ideType: "ANTIGRAVITY" },
    });
    const account = accountStatus.safeParse(status).data;
    const tierId = account?.paidTier?.id ?? account?.currentTier?.id;
    if (tierId) runtime.tier = tierId;

    await postControl(client, "fetchAdminControls", { project });
    const info = await postControl(client, "fetchUserInfo", { project });
    const region = userInfo.safeParse(info).data?.regionCode;
    if (region) runtime.region = region;
    await postControl(client, "retrieveUserQuotaSummary", { project });
    const listed = await postControl(client, "listExperiments", { project });
    const first = await fetchConfig(client);
    const second = await fetchConfig(client);
    const minimum = first ?? second ?? gzipMinimumFromFlags(experiments.safeParse(listed).data?.flags);
    if (minimum !== undefined && runtimes.get(authorization) === runtime && !runtime.signal.aborted) {
      runtime.gzipMinimum = minimum;
      setNativeGzipMinimum(authorization, minimum);
    }
  });
  return runtime.ready;
}

/** Write the trajectory ACL once per token, endpoint and trajectory. */
export async function writeTrajectoryAcls(
  credentials: NativeControlCredentials,
  trajectoryId: string,
  baseUrl = CCPA_ENDPOINT,
  fetcher?: FetchImpl,
): Promise<void> {
  const authorization = authorizationOf(credentials.token);
  const runtime = runtimes.get(authorization);
  if (!runtime) return;
  const endpoint = baseUrl.replace(/\/+$/, "");
  const key = JSON.stringify([endpoint, trajectoryId]);
  const existing = runtime.acls.get(key);
  if (existing) return existing;
  const client = { authorization, fetcher: fetcher ?? runtime.fetcher, signal: runtime.signal };
  const pending = postControl(client, "writeTrajectoryAcls", { trajectoryId }, endpoint).then((acknowledged) => {
    if (!acknowledged) runtime.acls.delete(key);
  });
  runtime.acls.set(key, pending);
  return pending;
}

export function nativeRuntimeFor(token: string): NativeRuntime | undefined {
  return runtimes.get(authorizationOf(token));
}

export function clearNativeControlState(): void {
  controlLifetime.abort();
  controlLifetime = new AbortController();
  for (const runtime of runtimes.values()) runtime.cancelExpiry?.();
  runtimes.clear();
  clearNativeRequestConfig();
}
