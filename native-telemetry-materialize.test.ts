import { expect, test } from "bun:test";
import { protobuf } from "./extension-fixture";
import { CAPTURED_TELEMETRY } from "./native-telemetry-capture";
import { createNativeTelemetryContext } from "./native-telemetry-context";
import { materializeTelemetry } from "./native-telemetry-materialize";
import {
  getInstallationIdentity,
  NATIVE_EMPTY_SESSION_ID,
  outboundWireUuid,
} from "./native-wire-identity";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const now = 1_810_000_001_123;
const identity = { version: "9.8.7", os: "linux", arch: "amd64" };

function execution() {
  return createNativeTelemetryContext({
    accountKey: "materialize-test-account",
    cascadeId: "11111111-1111-4111-8111-111111111111",
    trajectoryId: "22222222-2222-4222-8222-222222222222",
    requestTraceId: "33333333-3333-4333-8333-333333333333",
    conversationId: "44444444-4444-4444-8444-444444444444",
    requestId: "agent/cascade/1/trajectory/1",
    responseId: "live-response-$&",
    sessionId: "-987654321",
    model: "gemini-test-high",
    modelName: "Gemini Test (높음)",
    modelEnum: "MODEL_TEST",
    tier: "live-tier",
    region: "US",
    endedAt: now,
    durationMs: 321,
    firstTokenMs: 123,
  });
}

function payloads(events: Uint8Array) {
  return protobuf(events).all(3).map((event) => protobuf(protobuf(event).one(6)));
}

function namedRows(events: Uint8Array, name: string) {
  const event = payloads(events).flatMap((payload) => payload.all(6)).map(protobuf)
    .find((candidate) => candidate.text(1) === name);
  if (!event) throw new Error(`Missing telemetry event: ${name}`);
  return new Map(event.all(2).map(protobuf).map((row) => [row.text(1), row] as const));
}

test("maps host identifiers to deterministic wire UUIDv4 values and persistent installation identities", () => {
  const first = outboundWireUuid("host-session", "cascade");
  const second = outboundWireUuid("host-session", "cascade");
  const otherDomain = outboundWireUuid("host-session", "request");
  const otherSession = outboundWireUuid("other-session", "cascade");
  expect(first).toBe(second);
  expect(first).toMatch(UUID_V4);
  expect(otherDomain).toMatch(UUID_V4);
  expect(otherSession).toMatch(UUID_V4);
  expect(new Set([first, otherDomain, otherSession]).size).toBe(3);
  expect(NATIVE_EMPTY_SESSION_ID).toBe("-3750763034362895579");
  const account = getInstallationIdentity("materialize-test-a");
  expect(getInstallationIdentity("materialize-test-a")).toEqual(account);
  expect(account.machineId).toMatch(UUID_V4);
  expect(account.installationId).toMatch(UUID_V4);
  expect(account.ideInstallationId).toMatch(UUID_V4);
  expect(getInstallationIdentity("materialize-test-b").machineId).not.toBe(account.machineId);
});

for (const phase of ["startup", "generation"] as const) {
  test(`${phase} keeps only runnable events in wire order and binds every metadata envelope`, () => {
    const template = CAPTURED_TELEMETRY[phase];
    const kept = phase === "startup"
      ? [0, 1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 13, 17, 18]
      : Array.from({ length: 17 }, (_, index) => index);
    const context = execution();
    const result = materializeTelemetry(phase, template, context, now, identity);
    const original = protobuf(template.events).all(3).map(protobuf);
    const emitted = protobuf(result.events).all(3).map(protobuf);
    expect(result.eventCount).toBe(kept.length);
    expect(emitted).toHaveLength(kept.length);
    for (const [index, source] of kept.entries()) {
      const before = original[source]!;
      const event = emitted[index]!;
      expect(event.tags).toEqual(before.tags);
      expect(event.one(11)).toBe(before.one(11));
      expect(Number(event.one(1)) - now).toBe(Number(before.one(1)) - template.maxTimeMs);
      expect(Math.abs(Number(event.one(1)) - now)).toBeLessThan(10_000);
      const payload = protobuf(event.one(6));
      const captured = protobuf(before.one(6));
      expect(payload.tags).toEqual(captured.tags);
      for (const tag of [6, 38]) {
        if (captured.tags.includes(tag)) expect(protobuf(payload.one(tag)).text(1)).toBe(protobuf(captured.one(tag)).text(1));
      }
      expect([16, 17, 18, 19, 22, 25, 27].map(payload.text)).toEqual([
        "antigravity", identity.version, identity.os, identity.arch, "live-tier", "US", "cli",
      ]);
    }
    const raw = Buffer.from(result.events).toString("latin1");
    for (const sentinel of [
      "00000000-0000-4000-8000-", "s0Eia6LSN8Wz9tMP4NvqqAc", "c43bbb89e7de48d28e4c04585484890c",
      "-381564819530033432", "MODEL_PLACEHOLDER_M532", "Gemini 4 Neon (High)", "gemini-4-neon",
      "LS_ERROR", "print_mode_invoked", "aicode_parity_diff", "pre_invocation", "summary_store_perf",
      "1.5.32", "darwin", "arm64", "g1-pro-tier",
    ]) expect(raw).not.toContain(sentinel);
    for (const uuid of raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []) {
      expect(uuid).toMatch(UUID_V4);
    }
    expect(raw).toContain(context.cascadeId);
    expect(raw).toContain(context.trajectoryId);
    expect(raw).toContain(context.installation.machineId);
    if (phase === "generation") {
      expect(raw).toContain("post_invocation");
      expect(raw).toContain(context.requestTraceId);
      expect(raw).toContain("live-response-$&");
      expect(raw).toContain(context.sessionId);
      expect(raw).toContain(context.model);
      expect(raw).toContain(context.modelEnum);
      expect(Buffer.from(result.events).toString()).toContain(context.modelName);
    }
  });

  test(`${phase} does not inherit tier or region when runtime metadata is unavailable`, () => {
    const context = createNativeTelemetryContext({ endedAt: now });
    const result = materializeTelemetry(phase, CAPTURED_TELEMETRY[phase], context, now, identity);
    for (const payload of payloads(result.events)) {
      expect(payload.text(22)).toBe("");
      expect(payload.text(25)).toBe("");
    }
  });
}

test("binds installation and event-specific timing without assigning whole-run latency to startup substeps", () => {
  const context = execution();
  const startup = materializeTelemetry("startup", CAPTURED_TELEMETRY.startup, context, now, identity);
  const generation = materializeTelemetry("generation", CAPTURED_TELEMETRY.generation, execution(), now, identity);
  const hub = namedRows(startup.events, "hub_store_load_succeeded");
  const token = namedRows(generation.events, "time_to_first_token");
  for (const rows of [hub, token]) {
    expect(rows.get("machineId")?.text(2)).toBe(context.installation.machineId);
    expect(rows.get("ideVersion")?.text(2)).toBe(identity.version);
    expect(rows.get("ideName")?.text(2)).toBe("antigravity");
    expect(rows.get("os")?.text(2)).toBe(identity.os);
    expect(rows.get("subclientType")?.text(2)).toBe("cli");
  }
  expect(hub.get("installation_id")?.text(2)).toBe(context.installation.installationId);
  expect(hub.get("antigravity_ide_installation_id")?.text(2)).toBe(context.installation.ideInstallationId);
  expect(token.get("model")?.text(2)).toBe(context.model);
  for (const [events, name, key, expected] of [
    [startup.events, "LS_BINARY_STARTUP", "durationMs", 30],
    [startup.events, "auth_post_auth_init", "duration_ms", 0],
    [startup.events, "summaries_reconciled", "duration_ms", 0],
    [startup.events, "startup_completed", "duration_ms", 321],
    [generation.events, "time_to_first_token", "duration_ms", 123],
  ] as const) {
    const row = namedRows(events, name).get(key);
    expect(row?.text(2)).toBe(String(expected));
    expect(row?.one(3)).toBe(BigInt(expected));
  }
});

test("shares anonymous IDs within each batch but not across batches, preserving trajectory and installation roles", () => {
  const context = execution();
  function startupIds() {
    const result = materializeTelemetry("startup", CAPTURED_TELEMETRY.startup, context, now, identity);
    const batch = payloads(result.events);
    const records = batch.flatMap((payload) => payload.all(11)).map(protobuf);
    const references = batch.flatMap((payload) => payload.all(13)).map((item) => protobuf(protobuf(item).one(1)));
    const ids = records.map((record) => protobuf(record.one(6)).text(3));
    expect(ids).toEqual(references.map((reference) => reference.text(2)));
    expect(new Set(ids).size).toBe(2);
    expect(records[1]?.text(1)).toBe(context.trajectoryId);
    expect(records[1]?.text(2)).toBe(context.cascadeId);
    expect(namedRows(result.events, "hub_store_load_succeeded").get("installation_id")?.text(2)).toBe(context.installation.installationId);
    return ids;
  }
  const first = startupIds();
  const second = startupIds();
  for (const id of first) expect(second).not.toContain(id);
});

test("shifts nested seconds and microseconds once and binds hook request and trajectory roles", () => {
  const context = execution();
  const template = CAPTURED_TELEMETRY.generation;
  const result = materializeTelemetry("generation", template, context, now, identity);
  const delta = BigInt(now - template.maxTimeMs);
  const batch = payloads(result.events);
  const hook = protobuf(batch[4]!.one(38));
  expect(hook.text(1)).toBe("post_invocation");
  expect(hook.text(7)).toBe(context.trajectoryId);
  expect(hook.text(8)).toBe(context.requestTraceId);
  expect(hook.one(6)).toBe(1_797_407_159_751_954n + delta * 1000n);
  const record = protobuf(batch[1]!.one(12));
  expect(record.text(8)).toBe(context.cascadeId);
  const invocation = protobuf(protobuf(record.one(1)).one(5));
  const timestamp = protobuf(invocation.one(1));
  expect(timestamp.one(1)).toBe(1_797_407_155n + delta / 1000n);
  expect(timestamp.one(2)).toBe(161_399_000n);
});

test("binds map-only identity roles without confusing conversation and cascade IDs", () => {
  const context = execution();
  // Exercise roles missing from the retained maps without enabling excluded events.
  const name = "SEND_USER_CASCADE_MESSAGE_LATENCY";
  const expected = {
    arch: identity.arch,
    trajectory_id: context.trajectoryId,
    cascade_id: context.cascadeId,
    conversationId: context.conversationId,
    model_name: context.modelName,
    sessionID: context.sessionId,
    total_latency_ms: String(context.durationMs),
  };
  const events = Object.keys(expected).flatMap((key) => {
    // A one-row event keeps each input length within a single varint byte.
    const row = [10, key.length, ...Buffer.from(key), 18, 1, 48];
    const body = [10, name.length, ...Buffer.from(name), 18, row.length, ...row];
    return [26, body.length + 4, 50, body.length + 2, 50, body.length, ...body];
  });
  const template = { ...CAPTURED_TELEMETRY.startup, events: Uint8Array.from(events), eventCount: Object.keys(expected).length };
  const result = materializeTelemetry("startup", template, context, now, identity);
  const rows = payloads(result.events).map((payload) => protobuf(protobuf(payload.one(6)).one(2)));
  expect(Object.fromEntries(rows.map((row) => [row.text(1), row.text(2)]))).toEqual(expected);
});

test("preserves fixed-width fields and opaque byte boundaries while shifting nested milliseconds once", () => {
  const context = execution();
  const template = CAPTURED_TELEMETRY.generation;
  // Reuse the first recorded epoch-ms varint as a nested field alongside fixed32/64.
  const epoch = template.events.subarray(4, 10);
  const fixed = [13, 0, 1, 2, 3, 17, 4, 5, 6, 7, 8, 9, 10, 11];
  const opaque = [255, ...Buffer.from("s0Eia6LSN8Wz9tMP4NvqqAc"), 0];
  const payload = [26, epoch.length + 1, 8, ...epoch, 34, fixed.length, ...fixed, 42, opaque.length, ...opaque];
  const installation = Buffer.from("00000000-0000-4000-8000-000000000007");
  const events = Uint8Array.from([
    26, payload.length + installation.length + 4, 50, payload.length, ...payload, 58, installation.length, ...installation,
  ]);
  const result = materializeTelemetry("generation", { ...template, events, eventCount: 1 }, context, now, identity);
  const event = protobuf(protobuf(result.events).one(3));
  expect(event.text(7)).toBe(context.installation.installationId);
  const output = protobuf(event.one(6));
  expect(protobuf(output.one(3)).one(1)).toBe(BigInt(now - 75));
  expect(output.one(4)).toEqual(Uint8Array.from(fixed));
  expect(output.one(5)).toEqual(Uint8Array.from([255, ...Buffer.from("live-response-$&"), 0]));
});
