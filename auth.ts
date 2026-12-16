import { LoginCancelledError, OAuthError } from "@oh-my-pi/pi-ai/error";
import { OAuthCallbackFlow } from "@oh-my-pi/pi-ai/oauth/callback-server";
import { generatePKCE } from "@oh-my-pi/pi-ai/oauth/pkce";
import type { OAuthController, OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { AGY_OAUTH_CLIENT_ID } from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { z } from "zod";
import { formatAntigravityUserAgent, resolveNativeClientIdentity } from "./native-identity";
import { antigravityFetch } from "./transport";

export const PROVIDER_ID = "google-antigravity";
export const CCPA_ENDPOINT = (process.env.CLOUD_CODE_URL || "https://daily-cloudcode-pa.googleapis.com").replace(/\/+$/, "");
const AUTHORIZE_ENDPOINT = "https://accounts.google.com/o/oauth2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v2/userinfo";
// Public installed-application value, as shipped in pi-ai's AGY credentials module.
const CLIENT_SECRET = atob("R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY=");
const SCOPES = ["cloud-platform", "userinfo.email", "userinfo.profile", "cclog", "experimentsandconfigs", "aicode"]
  .map((scope) => `https://www.googleapis.com/auth/${scope}`).join(" ");

// Resolve version and client library from the installed agy binary so identity
// updates with the CLI instead of pinning a release-specific User-Agent.
export function antigravityUserAgent(): string {
  return formatAntigravityUserAgent(resolveNativeClientIdentity());
}

/** Headers used by native agy for CCPA and AICode API calls. */
export function antigravityApiHeaders(authorization: string, json = true): Record<string, string> {
  return {
    Authorization: authorization,
    ...(json ? { "Content-Type": "application/json" } : {}),
    "User-Agent": antigravityUserAgent(),
    "X-Aicode-Account-Track": "consumer",
  };
}

export function isAntigravityTokenRequest(url: URL, body: RequestInit["body"]): boolean {
  return url.href === TOKEN_ENDPOINT && typeof body === "string" &&
    new URLSearchParams(body).get("client_id") === AGY_OAUTH_CLIENT_ID;
}

export function isAntigravityUserinfoRequest(url: URL, userAgent: string | null): boolean {
  return url.href === USERINFO_ENDPOINT && userAgent === "Go-http-client/1.1";
}

const oauthText = z.union([z.string().min(1), z.number().transform(String)]);
const tokenGrant = z.object({
  access_token: oauthText,
  refresh_token: oauthText.optional().catch(undefined),
  expires_in: z.number(),
});
const tokenRefusal = z.object({
  error: z.enum([
    "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client",
    "unsupported_grant_type", "invalid_scope", "invalid_token",
  ]),
});
const userinfo = z.object({ email: oauthText });

async function requestToken(
  kind: "token-exchange" | "token-refresh",
  params: Record<string, string>,
  fetcher: FetchImpl,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw new LoginCancelledError();
  const timeout = AbortSignal.timeout(30000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  let body: unknown;
  try {
    response = await fetcher(TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Go-http-client/1.1",
      },
      body: new URLSearchParams({ ...params, client_id: AGY_OAUTH_CLIENT_ID, client_secret: CLIENT_SECRET }).toString(),
      signal: requestSignal,
    });
    body = await response.json().catch(() => undefined);
    requestSignal.throwIfAborted();
  } catch {
    if (signal?.aborted) throw new LoginCancelledError();
    throw new OAuthError(timeout.aborted ? "Antigravity token request timed out" : "Antigravity token request failed", {
      provider: PROVIDER_ID,
      kind: timeout.aborted ? "timeout" : kind,
    });
  }
  if (!response.ok) {
    // Keep the recognized refusal code for the host's refresh classification, not the response body.
    const code = tokenRefusal.safeParse(body).data?.error;
    throw new OAuthError(`Antigravity ${kind} failed: HTTP ${response.status}${code ? ` ${code}` : ""}`, {
      provider: PROVIDER_ID,
      kind,
      status: response.status,
      ...(code ? { code } : {}),
    });
  }
  const result = tokenGrant.safeParse(body);
  if (!result.success) {
    throw new OAuthError("Antigravity token response is missing a valid access token or expiry", {
      provider: PROVIDER_ID,
      kind: "validation",
    });
  }
  return {
    access: result.data.access_token,
    refresh: result.data.refresh_token,
    expires: Date.now() + result.data.expires_in * 1000 - 300000,
  };
}

class ConsumerOAuthFlow extends OAuthCallbackFlow {
  #verifier = "";

  constructor(callbacks: OAuthController, private readonly fetcher: FetchImpl) {
    super(callbacks, 0, "/auth/callback");
  }

  override async generateAuthUrl(state: string, redirectUri: string) {
    const { verifier, challenge } = await generatePKCE();
    this.#verifier = verifier;
    const params = new URLSearchParams({
      client_id: AGY_OAUTH_CLIENT_ID,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: SCOPES,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      access_type: "offline",
      prompt: "consent",
    });
    return { url: `${AUTHORIZE_ENDPOINT}?${params}`, instructions: "Complete the sign-in in your browser." };
  }

  override async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
    const { signal } = this.ctrl;
    const tokens = await requestToken("token-exchange", {
      grant_type: "authorization_code",
      code: code.replace(/#.*$/s, ""),
      redirect_uri: redirectUri,
      code_verifier: this.#verifier,
    }, this.fetcher, signal);
    let email: string | undefined;
    try {
      const userinfoOptions: RequestInit = {
        headers: {
          Authorization: `Bearer ${tokens.access}`,
          "User-Agent": "Go-http-client/1.1",
        },
        ...(signal ? { signal } : {}),
      };
      const response = await this.fetcher(USERINFO_ENDPOINT, userinfoOptions);
      if (response.ok) email = userinfo.safeParse(await response.json()).data?.email;
    } catch {
      // Userinfo is best-effort; only cancellation ends sign-in here.
    }
    if (signal?.aborted) throw new LoginCancelledError();
    return { ...tokens, refresh: tokens.refresh ?? "", ...(email === undefined ? {} : { email }) };
  }
}

const metadata = { ideType: "ANTIGRAVITY" };
const tier = z.object({
  id: z.string().optional(),
  quotaAccessOverride: z.object({
    label: z.string().optional(),
    description: z.string().optional(),
  }).nullish().catch(undefined),
});
const accountStatus = z.object({
  cloudaicompanionProject: z.string().optional(),
  currentTier: tier.nullish(),
  paidTier: tier.nullish(),
  allowedTiers: z.array(tier).optional(),
  ineligibleTiers: z.array(z.object({
    tierId: z.string().optional(),
    reasonMessage: z.string().optional(),
    validationUrl: z.string().optional(),
  })).optional(),
});
const operation = z.object({
  name: z.string().optional(),
  done: z.boolean().optional(),
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).nullish(),
  response: z.object({
    cloudaicompanionProject: z.object({ id: z.string().optional() }).nullish(),
  }).nullish(),
});

function provisioningError(message: string, status?: number) {
  return new OAuthError(message, {
    provider: PROVIDER_ID,
    kind: "discovery",
    ...(status === undefined ? {} : { status }),
  });
}

async function discoverProject(credentials: OAuthCredentials, callbacks: OAuthController, fetcher: FetchImpl) {
  const authorization = `Bearer ${credentials.access}`;
  const signal = AbortSignal.timeout(30000);
  const requestSignal = callbacks.signal ? AbortSignal.any([signal, callbacks.signal]) : signal;
  async function request(path: string, body?: Record<string, unknown>): Promise<unknown> {
    const response = await fetcher(`${CCPA_ENDPOINT}/v1internal${path}`, {
      method: body ? "POST" : "GET",
      headers: antigravityApiHeaders(authorization, body !== undefined),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: requestSignal,
    });
    if (!response.ok) throw provisioningError(`Cloud Code Assist ${path} failed: HTTP ${response.status}`, response.status);
    return response.json();
  }
  async function loadStatus() {
    const initial = accountStatus.parse(await request(":loadCodeAssist", { metadata }));
    const project = initial.cloudaicompanionProject;
    if (initial.paidTier || !project) return initial;
    return accountStatus.parse(await request(":loadCodeAssist", { cloudaicompanionProject: project, metadata }));
  }

  callbacks.onProgress?.("Checking Cloud Code Assist account status...");
  try {
    const initial = await loadStatus();
    const quota = initial.paidTier?.quotaAccessOverride ?? initial.currentTier?.quotaAccessOverride;
    const quotaNote = quota && [quota.label, quota.description].filter(Boolean).join(": ");
    if (quotaNote) callbacks.onProgress?.(quotaNote);
    const ineligible = initial.ineligibleTiers?.find((row) => row.tierId === "free-tier");
    if (ineligible?.reasonMessage && !initial.allowedTiers?.some((row) => row.id === "free-tier")) {
      const validation = ineligible.validationUrl ? `\n${ineligible.validationUrl}` : "";
      throw provisioningError(`${ineligible.reasonMessage}${validation}`);
    }
    let projectId = initial.cloudaicompanionProject;
    if (!initial.currentTier) {
      callbacks.onProgress?.("Provisioning the Antigravity free tier...");
      let current = operation.parse(await request(":onboardUser", { tierId: "free-tier", metadata }));
      while (!current.done) {
        if (!current.name) throw provisioningError("Antigravity onboarding returned no operation name");
        await raceWithSignal(Bun.sleep(1000), requestSignal);
        current = operation.parse(await request(`/${current.name}`));
      }
      if (current.error) throw provisioningError(current.error.message ?? "Antigravity onboarding failed");
      projectId = current.response?.cloudaicompanionProject?.id || projectId;
    }
    if (!projectId) throw provisioningError("Cloud Code Assist did not return an Antigravity project ID");
    callbacks.onProgress?.("Checking Cloud Code Assist access...");
    await request(":fetchAvailableModels", { project: projectId });
    return projectId;
  } catch (error) {
    if (callbacks.signal?.aborted) throw new LoginCancelledError();
    if (error instanceof OAuthError) throw error;
    throw provisioningError(signal.aborted ? "Antigravity project discovery timed out" : "Could not discover the Antigravity project");
  }
}

export const antigravityOAuth = {
  name: "Google Antigravity (Gemini, Claude, GPT-OSS)",
  async login(callbacks: OAuthController): Promise<OAuthCredentials> {
    if (callbacks.signal?.aborted || !callbacks.onPrompt) throw new LoginCancelledError();
    const answer = await raceWithSignal(callbacks.onPrompt({
      message: "Google's Antigravity terms do not allow third-party sign-in, and Google has suspended accounts that used it. Type yes to accept this account risk and continue, or anything else to cancel.",
      riskAcknowledgement: true,
    }), callbacks.signal).catch((error: unknown) => {
      if (callbacks.signal?.aborted) throw new LoginCancelledError();
      throw error;
    });
    if (callbacks.signal?.aborted || answer.trim().toLowerCase() !== "yes") throw new LoginCancelledError();
    const fetcher = callbacks.fetch ?? antigravityFetch;
    const credentials = await new ConsumerOAuthFlow(callbacks, fetcher).login();
    if (!credentials.refresh) {
      throw new OAuthError("No refresh token received. Please try again.", { provider: PROVIDER_ID, kind: "validation" });
    }
    const projectId = await discoverProject(credentials, callbacks, fetcher);
    if (callbacks.signal?.aborted) throw new LoginCancelledError();
    return { ...credentials, projectId };
  },
  async refreshToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
    if (!credentials.projectId) {
      throw new OAuthError(`${PROVIDER_ID} credentials are missing projectId; sign in again`, {
        provider: PROVIDER_ID,
        kind: "configuration",
      });
    }
    const tokens = await requestToken("token-refresh", {
      grant_type: "refresh_token",
      refresh_token: credentials.refresh,
      ...(credentials.activeOrganizationId === undefined ? {} : { organization_id: credentials.activeOrganizationId }),
    }, fetch, signal);
    return { ...credentials, ...tokens, refresh: tokens.refresh ?? credentials.refresh };
  },
  getApiKey(credentials: OAuthCredentials): string {
    return JSON.stringify({
      apiEndpoint: credentials.apiEndpoint,
      token: credentials.access,
      enterpriseUrl: credentials.enterpriseUrl,
      projectId: credentials.projectId,
      refreshToken: credentials.refresh,
      expiresAt: credentials.expires,
      email: credentials.email,
      accountId: credentials.accountId,
    });
  },
};
