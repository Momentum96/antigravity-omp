import { expect, test } from "bun:test";
import { LoginCancelledError, OAuthError } from "@oh-my-pi/pi-ai/error";
import { loadExtension } from "./extension-fixture";
import { antigravityUserAgent, CCPA_ENDPOINT, isAntigravityUserinfoRequest } from "./auth";

const ccpa = new URL(`${CCPA_ENDPOINT}/v1internal`).href;

test.each([
  { override: "", expected: "https://daily-cloudcode-pa.googleapis.com" },
  { override: "https://ccpa.example.invalid", expected: "https://ccpa.example.invalid" },
  { override: "https://ccpa.example.invalid///", expected: "https://ccpa.example.invalid" },
])("uses native consumer endpoint selection for CLOUD_CODE_URL=$override", ({ override, expected }) => {
  const child = Bun.spawnSync([process.execPath, "--eval", `
    import { CCPA_ENDPOINT, antigravityOAuth } from "./auth.ts";
    const paths = [];
    const credentials = await antigravityOAuth.login({
      onPrompt: async () => "yes",
      onAuth() {},
      onManualCodeInput: async () => "fake-code",
      async fetch(input) {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.href === "https://oauth2.googleapis.com/token")
          return Response.json({ access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 });
        if (url.href === "https://www.googleapis.com/oauth2/v2/userinfo")
          return Response.json({ email: "fake@example.invalid" });
        paths.push(url.pathname);
        if (url.pathname === "/v1internal:loadCodeAssist")
          return Response.json({
            cloudaicompanionProject: "fake-project",
            currentTier: { id: "g1-pro-tier" },
            paidTier: { id: "g1-pro-tier" },
          });
        if (url.pathname === "/v1internal:fetchAvailableModels")
          return Response.json({ models: {} });
        throw new Error("Unexpected endpoint: " + url.href);
      },
    });
    console.log(JSON.stringify({ endpoint: CCPA_ENDPOINT, paths, projectId: credentials.projectId }));
  `], {
    cwd: import.meta.dir,
    env: { ...process.env, CLOUD_CODE_URL: override },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(child.exitCode).toBe(0);
  expect(child.stderr.toString()).toBe("");
  expect(child.stdout.toString().trim()).toBe(JSON.stringify({
    endpoint: expected,
    paths: ["/v1internal:loadCodeAssist", "/v1internal:fetchAvailableModels"],
    projectId: "fake-project",
  }));
});

test("advertises agy's OAuth callback and PKCE contract when login starts", async () => {
  const { registration } = await loadExtension([]);
  const controller = new AbortController();
  let authorization: URL | undefined;
  let acknowledged = false;
  const error: unknown = await registration.oauth
    .login({
      signal: controller.signal,
      async onPrompt(prompt) {
        expect(prompt.riskAcknowledgement).toBe(true);
        expect(prompt.message).toContain("suspended accounts");
        acknowledged = true;
        return "yes";
      },
      onAuth(info) {
        expect(acknowledged).toBe(true);
        authorization = new URL(info.url);
        controller.abort();
      },
    })
    .catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(LoginCancelledError);
  if (!authorization) throw new Error("Login did not supply an authorization URL");

  expect(authorization.origin + authorization.pathname).toBe(
    "https://accounts.google.com/o/oauth2/auth",
  );
  expect(Bun.SHA256.hash(authorization.searchParams.get("client_id") ?? "", "hex")).toBe(
    "bf00c418024ba6bf606ccdc37120976e41bc429dd1d46ecf16a729aa532626ea",
  );
  expect(authorization.searchParams.get("scope")?.split(" ")).toEqual([
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
    "https://www.googleapis.com/auth/aicode",
  ]);
  expect(authorization.searchParams.get("response_type")).toBe("code");
  expect(authorization.searchParams.get("access_type")).toBe("offline");
  expect(authorization.searchParams.get("prompt")).toBe("consent");
  expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorization.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(authorization.searchParams.get("state")).toMatch(/^[a-f0-9]+$/);
  const redirect = new URL(authorization.searchParams.get("redirect_uri") ?? "");
  expect(redirect.protocol).toBe("http:");
  expect(redirect.hostname).toBe("localhost");
  expect(redirect.pathname).toBe("/auth/callback");
  expect(Number(redirect.port)).toBeGreaterThan(0);
});

test("declined or unavailable consent stops before any authorization URL", async () => {
  const { registration } = await loadExtension([]);
  const controller = new AbortController();
  let started = 0;
  const onAuth = () => {
    started++;
    controller.abort();
  };
  expect(await registration.oauth.login({ signal: controller.signal, onAuth })
    .catch((error: unknown) => error)).toBeInstanceOf(LoginCancelledError);
  expect(await registration.oauth.login({
    signal: controller.signal,
    onAuth,
    onPrompt: async () => "no",
  }).catch((error: unknown) => error)).toBeInstanceOf(LoginCancelledError);
  expect(started).toBe(0);
});

test("recognizes only the Antigravity userinfo endpoint and user agent", () => {
  const google = new URL("https://www.googleapis.com/oauth2/v2/userinfo");
  const local = new URL("http://127.0.0.1:1234/oauth2/v2/userinfo");
  expect(isAntigravityUserinfoRequest(google, "Go-http-client/1.1")).toBe(true);
  expect(isAntigravityUserinfoRequest(google, "Go-http-client/2.0")).toBe(false);
  expect(isAntigravityUserinfoRequest(google, null)).toBe(false);
  expect(isAntigravityUserinfoRequest(google, "another-provider")).toBe(false);
  expect(isAntigravityUserinfoRequest(local, "Go-http-client/1.1")).toBe(false);
  expect(isAntigravityUserinfoRequest(new URL("/oauth2/v2/other", google), "Go-http-client/1.1")).toBe(false);
});

test("projects a fake browser grant and preserves its account routing through refresh", async () => {
  const { registration } = await loadExtension([]);
  const calls: [string, string, string | null, string | null][] = [];
  let redirect: string | null = null;
  const loginStarted = Date.now();
  const credentials = await registration.oauth.login({
    onPrompt: async () => "yes",
    onAuth(info) {
      redirect = new URL(info.url).searchParams.get("redirect_uri");
    },
    onManualCodeInput: async () => "fake-authorization-code",
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      calls.push([url.href, init?.method ?? "GET", headers.get("user-agent"), headers.get("x-aicode-account-track")]);
      if (url.href === "https://oauth2.googleapis.com/token") {
        if (typeof init?.body !== "string") throw new Error("Expected a form-encoded string");
        const form = new URLSearchParams(init.body);
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("code")).toBe("fake-authorization-code");
        expect(form.get("redirect_uri")).toBe(redirect);
        expect(Boolean(form.get("client_secret"))).toBe(true);
        expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]+$/);
        return Response.json({ access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 });
      }
      expect(headers.get("authorization")).toBe("Bearer fake-access");
      if (url.href === "https://www.googleapis.com/oauth2/v2/userinfo")
        return Response.json({ email: "fake@example.invalid" });
      if (url.href === `${ccpa}:loadCodeAssist`) {
        expect(init?.body).toBe(JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }));
        return Response.json({ currentTier: {}, paidTier: {}, cloudaicompanionProject: "fake-project" });
      }
      if (url.href === `${ccpa}:fetchAvailableModels`) {
        expect(init?.body).toBe(JSON.stringify({ project: "fake-project" }));
        return Response.json({ models: {} });
      }
      throw new Error("Unexpected fake OAuth route");
    },
  });
  expect(calls).toEqual([
    ["https://oauth2.googleapis.com/token", "POST", "Go-http-client/1.1", null],
    ["https://www.googleapis.com/oauth2/v2/userinfo", "GET", "Go-http-client/1.1", null],
    [`${ccpa}:loadCodeAssist`, "POST", antigravityUserAgent(), "consumer"],
    [`${ccpa}:fetchAvailableModels`, "POST", antigravityUserAgent(), "consumer"],
  ]);
  expect(credentials).toMatchObject({
    access: "fake-access", refresh: "fake-refresh", projectId: "fake-project", email: "fake@example.invalid",
  });
  expect(credentials.expires).toBeGreaterThanOrEqual(loginStarted + 3300000);
  expect(credentials.expires).toBeLessThanOrEqual(Date.now() + 3300000);

  const original = globalThis.fetch;
  let refreshCount = 0;
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.href).toBe("https://oauth2.googleapis.com/token");
    expect(new Headers(init?.headers).get("user-agent")).toBe("Go-http-client/1.1");
    if (typeof init?.body !== "string") throw new Error("Expected a form-encoded string");
    const form = new URLSearchParams(init.body);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("fake-refresh");
    expect(form.get("organization_id")).toBe("fake-organization");
    return Response.json({
      access_token: "fake-next-access",
      expires_in: 3600,
      // Token responses must not override routing metadata.
      projectId: "other-project",
      email: "other@example.invalid",
      accountId: "other-account",
      ...(refreshCount++ === 0 ? {} : { refresh_token: "fake-rotated-refresh" }),
    });
  }, { preconnect: original.preconnect });
  try {
    const refreshStarted = Date.now();
    const refreshed = await registration.oauth.refreshToken({
      ...credentials, accountId: "fake-account", apiEndpoint: "preserved", activeOrganizationId: "fake-organization",
    });
    expect(refreshed.expires).toBeGreaterThanOrEqual(refreshStarted + 3300000);
    expect(refreshed.expires).toBeLessThanOrEqual(Date.now() + 3300000);
    expect(JSON.parse(registration.oauth.getApiKey(refreshed))).toEqual({
      token: "fake-next-access",
      projectId: "fake-project",
      refreshToken: "fake-refresh",
      expiresAt: refreshed.expires,
      email: "fake@example.invalid",
      accountId: "fake-account",
      apiEndpoint: "preserved",
    });
    expect((await registration.oauth.refreshToken(refreshed)).refresh).toBe("fake-rotated-refresh");
  } finally {
    globalThis.fetch = original;
  }
});

test("exchanges only the matching loopback callback with its PKCE verifier and rejects a grant without refresh", async () => {
  const { registration } = await loadExtension([]);
  const controller = new AbortController();
  const authorization = Promise.withResolvers<URL>();
  const exchanges: URLSearchParams[] = [];
  const result = registration.oauth.login({
    signal: controller.signal,
    onPrompt: async () => "yes",
    onAuth: ({ url }) => authorization.resolve(new URL(url)),
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href === "https://www.googleapis.com/oauth2/v2/userinfo") return new Response(null, { status: 503 });
      expect(url.href).toBe("https://oauth2.googleapis.com/token");
      if (typeof init?.body !== "string") throw new Error("Expected a form-encoded string");
      exchanges.push(new URLSearchParams(init.body));
      return Response.json({ access_token: "fake-access", expires_in: 3600 });
    },
  }).catch((error: unknown) => error);
  try {
    const auth = await Promise.race([authorization.promise, result.then((error) => { throw error; })]);
    const redirect = new URL(auth.searchParams.get("redirect_uri") ?? "");
    expect(redirect.protocol).toBe("http:");
    expect(redirect.hostname).toBe("localhost");
    const challenge = auth.searchParams.get("code_challenge");
    if (!challenge) throw new Error("Login did not supply a PKCE challenge");
    const callback = new URL(redirect);
    callback.searchParams.set("code", "wrong-state-code");
    callback.searchParams.set("state", "wrong-state");
    expect((await fetch(callback, { redirect: "error" })).status).toBe(500);
    expect(exchanges).toEqual([]);
    callback.searchParams.set("code", "matching-code");
    callback.searchParams.set("state", auth.searchParams.get("state") ?? "");
    expect((await fetch(callback, { redirect: "error" })).status).toBe(200);
    const error = await result;
    expect(error).toBeInstanceOf(OAuthError);
    expect(error).toMatchObject({ kind: "validation", message: "No refresh token received. Please try again." });
    const exchange = exchanges[0];
    if (!exchange) throw new Error("The matched callback did not exchange a code");
    expect(exchange.get("code")).toBe("matching-code");
    expect(exchange.get("redirect_uri")).toBe(redirect.href);
    expect(Bun.SHA256.hash(exchange.get("code_verifier") ?? "", "base64url")).toBe(challenge);
    expect(await fetch(redirect, { redirect: "error" }).catch((reason: unknown) => reason)).toBeInstanceOf(Error);
  } finally {
    controller.abort();
    await result;
  }
});

test("reports Google refresh refusal to the host without exposing the response body", async () => {
  const { registration } = await loadExtension([]);
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => Response.json({
    error: "invalid_grant",
    error_description: "fake-private-token",
  }, { status: 400 }), { preconnect: original.preconnect });
  try {
    const error = await registration.oauth.refreshToken({
      access: "fake-access", refresh: "fake-refresh", expires: 0, projectId: "fake-project",
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(OAuthError);
    expect(error).toMatchObject({ code: "invalid_grant", status: 400, kind: "token-refresh" });
    expect(String(error)).toContain("invalid_grant");
    expect(String(error)).not.toContain("fake-private-token");
  } finally {
    globalThis.fetch = original;
  }
});

test.each([
  { currentTier: { quotaAccessOverride: { label: "Team quota", description: "Shared pool" } }, paidTier: undefined, onboardProject: undefined, pending: false, expectedProject: "initial-project" },
  { currentTier: undefined, paidTier: {}, onboardProject: "onboard-project", pending: true, expectedProject: "onboard-project" },
  { currentTier: undefined, paidTier: {}, onboardProject: undefined, pending: false, expectedProject: "initial-project" },
])("matches native consumer provisioning and project selection: %j", async ({
  currentTier, paidTier, onboardProject, pending, expectedProject,
}) => {
  const { registration } = await loadExtension([]);
  const calls: string[] = [];
  let loads = 0;
  const progress: string[] = [];
  const credentials = await registration.oauth.login({
    onProgress: (message) => { progress.push(message); },
    onPrompt: async () => "yes",
    onAuth() {},
    onManualCodeInput: async () => "fake-authorization-code",
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href === "https://oauth2.googleapis.com/token")
        return Response.json({ access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600 });
      if (url.href === "https://www.googleapis.com/oauth2/v2/userinfo")
        return Response.json({ email: "fake@example.invalid" });
      calls.push(url.href);
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer fake-access");
      expect(headers.get("x-aicode-account-track")).toBe("consumer");
      const completed = {
        done: true,
        ...(onboardProject ? { response: { cloudaicompanionProject: { id: onboardProject } } } : {}),
      };
      if (url.href === `${ccpa}/operations/local-onboarding`) {
        expect(init?.method).toBe("GET");
        expect(init?.body).toBeUndefined();
        expect(headers.has("content-type")).toBe(false);
        return Response.json(completed);
      }
      expect(init?.method).toBe("POST");
      expect(headers.get("content-type")).toBe("application/json");
      if (typeof init?.body !== "string") throw new Error("Expected a JSON string body");
      const body: unknown = JSON.parse(init.body);
      if (url.href === `${ccpa}:loadCodeAssist`) {
        expect(body).toEqual({
          metadata: { ideType: "ANTIGRAVITY" },
          ...(loads++ ? { cloudaicompanionProject: "initial-project" } : {}),
        });
        return Response.json({ currentTier, paidTier, cloudaicompanionProject: "initial-project" });
      }
      if (url.href === `${ccpa}:onboardUser`) {
        expect(body).toEqual({ tierId: "free-tier", metadata: { ideType: "ANTIGRAVITY" } });
        return Response.json(pending ? { name: "operations/local-onboarding", done: false } : completed);
      }
      if (url.href === `${ccpa}:fetchAvailableModels`) {
        expect(body).toEqual({ project: expectedProject });
        return Response.json({ models: {} });
      }
      throw new Error("Unexpected fake provisioning route");
    },
  });
  expect(credentials.projectId).toBe(expectedProject);
  expect(progress.includes("Team quota: Shared pool")).toBe(Boolean(currentTier?.quotaAccessOverride));
  expect(calls).toEqual([
    `${ccpa}:loadCodeAssist`,
    ...(!paidTier ? [`${ccpa}:loadCodeAssist`] : []),
    ...(!currentTier ? [`${ccpa}:onboardUser`] : []),
    ...(pending ? [`${ccpa}/operations/local-onboarding`] : []),
    `${ccpa}:fetchAvailableModels`,
  ]);
});
