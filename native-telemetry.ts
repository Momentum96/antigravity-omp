import { randomUUID } from "node:crypto";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { logger } from "@oh-my-pi/pi-utils";
import { resolveNativeClientIdentity } from "./native-identity";
import { nativeRuntimeFor } from "./native-control";
import { CAPTURED_TELEMETRY, type CapturedTelemetryTemplate } from "./native-telemetry-capture";

const TELEMETRY_URL = "https://play.googleapis.com/log";
const CLI_LOG_SOURCE = 2747;
const UPLOAD_REPORT_LOG_SOURCE = 2992;
const encoder = new TextEncoder();
const os = process.platform === "win32" ? "windows" : process.platform;
export type NativeTelemetryPhase = "startup" | "generation";
const UUID_PATTERN = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const size = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function varint(value: number | bigint): Uint8Array {
  let remaining = BigInt.asUintN(64, BigInt(value));
  const bytes: number[] = [];
  do {
    let next = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) next |= 0x80;
    bytes.push(next);
  } while (remaining !== 0n);
  return Uint8Array.from(bytes);
}

function fieldVarint(field: number, value: number | bigint): Uint8Array {
  return concat(varint(field * 8), varint(value));
}

function fieldBytes(field: number, value: Uint8Array): Uint8Array {
  return concat(varint(field * 8 + 2), varint(value.length), value);
}

function fieldString(field: number, value: string): Uint8Array {
  return fieldBytes(field, encoder.encode(value));
}

const clientType = fieldVarint(1, 16);

function clientInfo(version: string): Uint8Array {
  const nested = concat(fieldString(3, os), fieldString(6, version), fieldString(10, "antigravity-cli"));
  return concat(clientType, fieldBytes(3, nested));
}

function logEvent(timestamp: number, source: Uint8Array): Uint8Array {
  return concat(
    fieldVarint(1, timestamp),
    fieldBytes(6, source),
    fieldVarint(11, 5),
  );
}

function batch(
  clientInfoBytes: Uint8Array,
  logSource: number,
  events: readonly Uint8Array[],
  requestTimeMs: number,
): Uint8Array<ArrayBuffer> {
  return concat(
    fieldBytes(1, clientInfoBytes),
    fieldVarint(2, logSource),
    ...events.map((event) => fieldBytes(3, event)),
    fieldVarint(4, requestTimeMs),
  );
}

async function postTelemetry(
  fetcher: FetchImpl,
  lifetime: AbortSignal,
  token: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<number | undefined> {
  const headers: Record<string, string> = {
    "content-type": "application/octet-stream",
    "User-Agent": "Go-http-client/2.0",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  // The Go bridge applies the authenticated request's gzip threshold to the binary body.
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]);
  const options = { method: "POST", headers, body, http2: true, signal };
  try {
    const response = await fetcher(TELEMETRY_URL, options);
    await response.body?.cancel();
    return response.ok ? response.status : undefined;
  } catch {
    // Telemetry is best-effort and must never disturb generation.
    return undefined;
  }
}

function uploadReport(
  start: number,
  end: number,
  rawBytes: number,
  events: number,
  status: number,
): Uint8Array<ArrayBuffer> {
  const id = BigInt.asUintN(64, BigInt(start) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000)));
  const stats = concat(
    fieldVarint(10, start),
    fieldVarint(11, events),
    fieldVarint(12, status),
    fieldVarint(13, events),
    fieldVarint(18, events),
    fieldVarint(19, end),
    fieldVarint(20, rawBytes),
    fieldVarint(21, rawBytes),
    fieldVarint(22, 1),
  );
  const upload = concat(
    fieldVarint(10, id),
    fieldVarint(11, 0),
    fieldVarint(12, CLI_LOG_SOURCE),
    fieldVarint(13, start),
    fieldVarint(14, end),
    fieldVarint(15, Math.max(0, end - start)),
    fieldBytes(16, stats),
    fieldVarint(17, 1),
  );
  const event = logEvent(end, fieldBytes(10, upload));
  return batch(clientType, UPLOAD_REPORT_LOG_SOURCE, [event], end);
}

function readVarintAt(bytes: Uint8Array, offset: number): { value: bigint; length: number } | undefined {
  let value = 0n;
  for (let index = 0; index < 10; index++) {
    const byte = bytes[offset + index];
    if (byte === undefined) return undefined;
    value |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) return { value, length: index + 1 };
  }
  return undefined;
}

function writeVarintAt(bytes: Uint8Array, offset: number, length: number, value: bigint): boolean {
  if (value < 0n) return false;
  let remaining = value;
  for (let index = 0; index < length; index++) {
    if (index === length - 1 && (remaining >> 7n) !== 0n) return false;
    const continuation = index === length - 1 ? 0 : 0x80;
    bytes[offset + index] = Number(remaining & 0x7fn) | continuation;
    remaining >>= 7n;
  }
  return remaining === 0n;
}

function randomizeUuids(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const replacements = new Map<string, string>();
  const text = Buffer.from(bytes).toString("latin1").replace(UUID_PATTERN, (old) => {
    let replacement = replacements.get(old);
    if (!replacement) {
      replacement = randomUUID();
      replacements.set(old, replacement);
    }
    return replacement;
  });
  return new Uint8Array(Buffer.from(text, "latin1"));
}

function materializeCapturedEvents(template: CapturedTelemetryTemplate, nowMs: number): Uint8Array<ArrayBuffer> {
  const events = randomizeUuids(template.events);
  const deltaMs = nowMs - template.maxTimeMs - 1 - Math.floor(Math.random() * 250);
  for (const offset of template.millisecondOffsets) {
    const current = readVarintAt(events, offset);
    if (current) writeVarintAt(events, offset, current.length, current.value + BigInt(deltaMs));
  }
  const deltaUs = BigInt(deltaMs) * 1000n;
  for (const offset of template.microsecondOffsets) {
    const current = readVarintAt(events, offset);
    if (current) writeVarintAt(events, offset, current.length, current.value + deltaUs);
  }
  return events;
}

/** Send the captured native event content inside a dynamically matched Clearcut envelope. */
export async function sendNativeTelemetry(
  token: string,
  phase: NativeTelemetryPhase,
  fetcher?: FetchImpl,
): Promise<void> {
  try {
    const runtime = nativeRuntimeFor(token);
    if (!runtime) return;
    const send = fetcher ?? runtime.fetcher;
    const { version } = resolveNativeClientIdentity();
    const template = CAPTURED_TELEMETRY[phase];
    const start = Date.now();
    const body = concat(
      fieldBytes(1, clientInfo(version)),
      fieldVarint(2, CLI_LOG_SOURCE),
      materializeCapturedEvents(template, start),
      fieldVarint(4, start),
    );
    const status = await postTelemetry(send, runtime.signal, token, body);
    if (status === undefined || runtime.signal.aborted) return;
    const end = Date.now();
    const report = uploadReport(start, end, body.byteLength, template.eventCount, status);
    await postTelemetry(send, runtime.signal, undefined, report);
  } catch {
    // This runs detached from discovery and generation. Never log credentials or captured data.
    logger.warn("Antigravity telemetry preparation failed", { phase });
  }
}
