import { randomUUID } from "node:crypto";
import type { NativeTelemetryContext, NativeTelemetryPhase } from "./native-telemetry-context";
import type { CapturedTelemetryTemplate } from "./native-telemetry-capture";
import { wireHash32 } from "./native-wire-identity";

type WireType = 0 | 1 | 2 | 5;
interface WireField {
  field: number;
  wireType: WireType;
  value: bigint | Uint8Array;
}

interface ClientIdentity {
  version: string;
  os: string;
  arch: string;
}

const IDE_NAME = "antigravity";
const SUBCLIENT = "cli";

// Capture-only/error/perf events must not be replayed for an unrelated run.
const OMIT_EVENTS: Record<NativeTelemetryPhase, ReadonlySet<number>> = {
  startup: new Set([7, 12, 14, 15, 16, 19, 20, 21, 22, 23, 24]),
  generation: new Set([17, 18, 19]),
};

function readVarint(bytes: Uint8Array, offset: number): { value: bigint; length: number } | undefined {
  let value = 0n;
  for (let index = 0; index < 10; index++) {
    const byte = bytes[offset + index];
    if (byte === undefined) return undefined;
    value |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) return { value, length: index + 1 };
  }
  return undefined;
}

function encodeVarint(value: bigint): Uint8Array {
  let remaining = BigInt.asUintN(64, value);
  const bytes: number[] = [];
  do {
    let next = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) next |= 0x80;
    bytes.push(next);
  } while (remaining !== 0n);
  return Uint8Array.from(bytes);
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function decodeFields(bytes: Uint8Array): WireField[] | undefined {
  const fields: WireField[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    if (!tag) return undefined;
    offset += tag.length;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (field < 1 || field > 10000) return undefined;
    if (wireType === 0) {
      const value = readVarint(bytes, offset);
      if (!value) return undefined;
      offset += value.length;
      fields.push({ field, wireType: 0, value: value.value });
    } else if (wireType === 2) {
      const length = readVarint(bytes, offset);
      if (!length || length.value > BigInt(bytes.length - offset - length.length)) return undefined;
      offset += length.length;
      const end = offset + Number(length.value);
      fields.push({ field, wireType: 2, value: bytes.subarray(offset, end) });
      offset = end;
    } else if (wireType === 1) {
      if (bytes.length - offset < 8) return undefined;
      fields.push({ field, wireType: 1, value: bytes.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 5) {
      if (bytes.length - offset < 4) return undefined;
      fields.push({ field, wireType: 5, value: bytes.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      return undefined;
    }
  }
  return fields;
}

function encodeFields(fields: readonly WireField[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const field of fields) {
    parts.push(encodeVarint(BigInt(field.field * 8 + field.wireType)));
    if (field.wireType === 0) parts.push(encodeVarint(field.value as bigint));
    else {
      const bytes = field.value as Uint8Array;
      if (field.wireType === 2) parts.push(encodeVarint(BigInt(bytes.length)));
      parts.push(bytes);
    }
  }
  return concat(parts);
}

function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  return bytes.every((byte) => byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127));
}

function asText(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("latin1");
}

function asBytes(text: string): Uint8Array {
  return Buffer.from(text, "utf8");
}

function placeholderValue(ordinal: string, context: NativeTelemetryContext, generated: Map<string, string>): string {
  const key = ordinal.replace(/^0+/, "") || "0";
  if (key === "2") return context.trajectoryId;
  if (key === "6") return context.requestTraceId;
  if (key === "7") return context.installation.installationId;
  if (key === "8") return context.cascadeId;
  let value = generated.get(key);
  if (!value) {
    value = randomUUID();
    generated.set(key, value);
  }
  return value;
}

function batchReplacer(context: NativeTelemetryContext) {
  const generated = new Map<string, string>();
  const replacements = new Map([
    ["s0Eia6LSN8Wz9tMP4NvqqAc", context.responseId ?? ""],
    ["c43bbb89e7de48d28e4c04585484890c", wireHash32(context.cascadeId, "session")],
    ["-381564819530033432", context.sessionId],
    ["MODEL_PLACEHOLDER_M532", context.modelEnum],
    ["Gemini 4 Neon (High)", context.modelName],
    ["gemini-4-neon-high", context.model],
    ["gemini-4-neon", context.model],
  ]);
  const literals = [...replacements.keys()].map((key) => RegExp.escape(key));
  const sentinel = new RegExp(`00000000-0000-4000-8000-(\\d{12})|${literals.join("|")}`, "g");
  return (bytes: Uint8Array) => {
    // Latin-1 is a reversible byte view, including opaque non-UTF8 prefixes.
    // Match once so a live model sharing the captured prefix isn't rewritten.
    const source = asText(bytes);
    const result = source.replace(sentinel, (match, ordinal: string | undefined) => {
      if (ordinal !== undefined) return placeholderValue(ordinal, context, generated);
      return asText(asBytes(replacements.get(match)!));
    });
    return result === source ? bytes : Buffer.from(result, "latin1");
  };
}

function keyOverride(
  key: string,
  eventName: string | undefined,
  context: NativeTelemetryContext,
  identity: ClientIdentity,
): string | number | undefined {
  switch (key) {
    case "installation_id":
      return context.installation.installationId;
    case "antigravity_ide_installation_id":
      return context.installation.ideInstallationId;
    case "machineId":
      return context.installation.machineId;
    case "ideName":
      return IDE_NAME;
    case "subclientType":
      return SUBCLIENT;
    case "ideVersion":
      return identity.version;
    case "os":
      return identity.os;
    case "arch":
      return identity.arch;
    case "trajectory_id":
      return context.trajectoryId;
    case "cascade_id":
      return context.cascadeId;
    case "conversationId":
      return context.conversationId;
    case "model":
      return context.model;
    case "model_name":
      return context.modelName;
    case "sessionID":
      return context.sessionId;
    case "duration_ms":
    case "durationMs":
      if (eventName === "time_to_first_token") return context.firstTokenMs ?? context.durationMs;
      // The startup context measures the whole warmup, not auth, LS, or store work.
      return eventName === "startup_completed" ? context.durationMs : undefined;
    case "total_latency_ms":
      return eventName === "SEND_USER_CASCADE_MESSAGE_LATENCY" ? context.durationMs : undefined;
    default:
      return undefined;
  }
}

function stringField(fields: readonly WireField[], fieldNumber: number): string | undefined {
  const field = fields.find((entry) => entry.field === fieldNumber && entry.wireType === 2);
  if (!field) return undefined;
  return asText(field.value as Uint8Array);
}

interface Batch {
  context: NativeTelemetryContext;
  identity: ClientIdentity;
  replace: (bytes: Uint8Array) => Uint8Array;
  deltaMs: number;
}

function transformFields(
  fields: readonly WireField[],
  batch: Batch,
  eventName: string | undefined,
  isPayload = false,
): WireField[] {
  const { identity, context, replace, deltaMs } = batch;
  const key = stringField(fields, 1);
  const override = key === undefined ? undefined : keyOverride(key, eventName, context, identity);
  return fields.map((field) => {
    if (field.wireType === 0) {
      const value = field.field === 3 && typeof override === "number"
        ? BigInt(override)
        : shiftTimestampRange(field.value as bigint, deltaMs);
      return { ...field, value };
    }
    if (field.wireType !== 2) return field;
    if (field.field === 2 && override !== undefined) return { ...field, value: asBytes(String(override)) };
    const bytes = field.value as Uint8Array;
    const nested = looksLikeText(bytes) ? undefined : decodeFields(bytes);
    if (!nested?.length) return { ...field, value: replace(bytes) };
    const transformed = transformFields(nested, batch, eventName);
    // Trajectory records repeat the client identity outside the metadata envelope.
    if (isPayload && field.field === 11) {
      setStringField(transformed, 7, identity.version);
      setStringField(transformed, 8, IDE_NAME);
      setStringField(transformed, 9, identity.os);
    }
    return { ...field, value: encodeFields(transformed) };
  });
}

function setStringField(fields: WireField[], fieldNumber: number, value: string): void {
  const index = fields.findIndex((field) => field.field === fieldNumber && field.wireType === 2);
  const replacement: WireField = { field: fieldNumber, wireType: 2, value: asBytes(value) };
  if (index >= 0) fields[index] = replacement;
  else fields.push(replacement);
}

function shiftTimestampRange(value: bigint, deltaMs: number): bigint {
  const delta = BigInt(Math.trunc(deltaMs));
  if (value >= 1_000_000_000_000n && value < 3_000_000_000_000n) return value + delta;
  if (value >= 1_000_000_000_000_000n && value < 3_000_000_000_000_000n) return value + delta * 1000n;
  if (value >= 1_000_000_000n && value < 3_000_000_000n) return value + delta / 1000n;
  return value;
}

export interface MaterializedTelemetry {
  readonly events: Uint8Array<ArrayBuffer>;
  readonly eventCount: number;
}

/** Bind a captured event batch to the actual installation, session and execution. */
export function materializeTelemetry(
  phase: NativeTelemetryPhase,
  template: CapturedTelemetryTemplate,
  context: NativeTelemetryContext,
  nowMs: number,
  identity: ClientIdentity,
): MaterializedTelemetry {
  const raw = template.events;
  const top = decodeFields(raw);
  if (!top) throw new Error("Invalid captured telemetry template");
  const deltaMs = nowMs - template.maxTimeMs;
  const batch = { context, identity, replace: batchReplacer(context), deltaMs };
  const kept: WireField[] = [];
  let index = 0;
  for (const entry of top) {
    if (entry.field !== 3 || entry.wireType !== 2) continue;
    const eventIndex = index++;
    if (OMIT_EVENTS[phase].has(eventIndex)) continue;
    const eventFields = decodeFields(entry.value as Uint8Array);
    if (!eventFields) throw new Error("Invalid captured telemetry event");
    const payloadIndex = eventFields.findIndex((field) => field.field === 6 && field.wireType === 2);
    if (payloadIndex < 0) throw new Error("Captured telemetry event has no payload");
    const payloadField = eventFields[payloadIndex];
    if (!payloadField) throw new Error("Captured telemetry event has no payload");
    const payload = decodeFields(payloadField.value as Uint8Array);
    if (!payload) throw new Error("Invalid captured telemetry payload");
    const namedEvent = payload.find((field) => field.field === 6 && field.wireType === 2);
    const eventName = namedEvent && stringField(decodeFields(namedEvent.value as Uint8Array) ?? [], 1);
    const transformed = transformFields(payload, batch, eventName, true);
    setStringField(transformed, 16, IDE_NAME);
    setStringField(transformed, 17, identity.version);
    setStringField(transformed, 18, identity.os);
    setStringField(transformed, 19, identity.arch);
    setStringField(transformed, 22, context.tier ?? "");
    setStringField(transformed, 25, context.region ?? "");
    setStringField(transformed, 27, SUBCLIENT);
    const shiftedEvent = eventFields.map((field, fieldIndex) => {
      if (fieldIndex === payloadIndex) return { ...payloadField, value: encodeFields(transformed) };
      if (field.wireType === 0) return { ...field, value: shiftTimestampRange(field.value as bigint, deltaMs) };
      if (field.wireType === 2) return { ...field, value: batch.replace(field.value as Uint8Array) };
      return field;
    });
    kept.push({ field: 3, wireType: 2, value: encodeFields(shiftedEvent) });
  }
  return { events: encodeFields(kept), eventCount: kept.length };
}
