import { expect, test } from "bun:test";
import { antigravityUserAgent, PROVIDER_ID } from "./auth";
import { loadExtension } from "./extension-fixture";

test("registers the quota provider before session startup", async () => {
  const { registration } = await loadExtension([], { startSession: false });
  expect(registration.usage.id).toBe(PROVIDER_ID);
});

test("reads grouped quota separately for each OAuth account over the CCPA endpoint", async () => {
  const resetTime = "2026-12-11T01:02:03.123456Z";
  const requests: unknown[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const authorization = request.headers.get("Authorization");
      requests.push([
        new URL(request.url).pathname, request.method, await request.json(), authorization,
        request.headers.get("User-Agent"), request.headers.get("Content-Type"),
        request.headers.get("X-Aicode-Account-Track"),
      ]);
      if (authorization === "Bearer denied-token") return new Response(null, { status: 403 });
      if (authorization === "Bearer empty-token") return Response.json({ buckets: [] });
      if (authorization === "Bearer limited-token") {
        return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
      }
      const remainingFraction = authorization === "Bearer first-token" ? 0 : 0.75;
      const remainingAmount = authorization === "Bearer first-token" ? "9007199254740993" : "17";
      return Response.json({
        groups: [{ displayName: "Agent", buckets: [
          { bucketId: "primary", displayName: "Fast", window: "Weekly", remainingFraction, resetTime },
          { bucketId: "blocked", displayName: "Disabled", disabled: true, remainingFraction: 0 },
          { bucketId: "malformed", remainingFraction: 3 },
        ] }],
        buckets: [
          { bucketId: "primary", displayName: "Fast", remainingFraction },
          { bucketId: "balance", displayName: "Other", remainingAmount },
        ],
      });
    },
  });
  const child = Bun.spawn([process.execPath, "--eval", `
    import { antigravityUsage } from "./usage.ts";
    const throttles = [];
    async function quota(id, projectId, signal) {
      try {
        return await antigravityUsage.fetchUsage({
          provider: antigravityUsage.id, signal,
          credential: {
            type: "oauth", accessToken: id + "-token", projectId, accountId: id, email: id + "@example.invalid",
          },
        }, { fetch, onRateLimit: (delay) => throttles.push([id, delay]) });
      } catch (error) {
        return { name: error.name, status: error.status };
      }
    }
    const results = await Promise.all([
      quota("first", "first-project"),
      quota("second", "second-project"),
      quota("denied", "denied-project"),
      quota("empty", "empty-project"),
      quota("limited", "limited-project"),
      quota("missing-project"),
      quota("aborted", "aborted-project", AbortSignal.abort()),
    ]);
    console.log(JSON.stringify({ results, throttles }));
  `], {
    cwd: import.meta.dir,
    env: { ...process.env, CLOUD_CODE_URL: `${server.url.origin}/ccpa///`, NO_PROXY: "127.0.0.1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(requests).toHaveLength(5);
  for (const id of ["first", "second", "denied", "empty", "limited"]) {
    expect(requests).toContainEqual([
      "/ccpa/v1internal:retrieveUserQuotaSummary", "POST", { project: `${id}-project` }, `Bearer ${id}-token`,
      antigravityUserAgent(), "application/json", "consumer",
    ]);
  }
  const { results: [first, second, denied, empty, limited, unprovisioned, aborted], throttles } = JSON.parse(stdout);
  for (const [id, report, remainingFraction, balanceLabel] of [
    ["first", first, 0, "Other (9007199254740993 remaining)"],
    ["second", second, 0.75, "Other (17 remaining)"],
  ] as const) {
    const scope = { provider: PROVIDER_ID, accountId: id, projectId: `${id}-project` };
    expect(report).toMatchObject({
      provider: PROVIDER_ID,
      metadata: { projectId: `${id}-project`, accountId: id, email: `${id}@example.invalid` },
      limits: [
        {
          id: "primary", label: "Agent: Fast", scope,
          window: { id: "Weekly", label: "Weekly", resetsAt: Date.parse(resetTime) },
          amount: { unit: "percent", remainingFraction, usedFraction: 1 - remainingFraction },
        },
        { id: "balance", label: balanceLabel, scope, amount: { unit: "unknown" } },
      ],
    });
  }
  expect(denied).toEqual({ name: "GoogleApiError", status: 403 });
  expect(empty).toMatchObject({ provider: PROVIDER_ID, limits: [] });
  expect(limited).toEqual({ name: "GoogleApiError", status: 429 });
  expect(throttles).toEqual([["limited", "120"]]);
  expect(unprovisioned).toBeNull();
  expect(aborted).toEqual({ name: "AbortError" });
});
