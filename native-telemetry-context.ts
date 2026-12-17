import { randomUUID } from "node:crypto";
import {
  getInstallationIdentity,
  NATIVE_EMPTY_SESSION_ID,
  outboundWireUuid,
  type NativeInstallationIdentity,
} from "./native-wire-identity";

export type NativeTelemetryPhase = "startup" | "generation";

export interface NativeTelemetryContextInput {
  readonly accountKey?: string | undefined;
  readonly cascadeId?: string | undefined;
  readonly trajectoryId?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly requestTraceId?: string | undefined;
  readonly responseId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly modelEnum?: string | undefined;
  readonly startedAt?: number | undefined;
  readonly firstTokenAt?: number | undefined;
  readonly endedAt?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly firstTokenMs?: number | undefined;
  readonly outcome?: "success" | "error" | "cancelled" | undefined;
  readonly tier?: string | undefined;
  readonly region?: string | undefined;
}

export interface NativeTelemetryContext extends NativeTelemetryContextInput {
  readonly installation: NativeInstallationIdentity;
  readonly cascadeId: string;
  readonly trajectoryId: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly requestTraceId: string;
  readonly sessionId: string;
  readonly model: string;
  readonly modelName: string;
  readonly modelEnum: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly durationMs: number;
  readonly outcome: "success" | "error" | "cancelled";
}

/** Complete omitted wire identity fields once, for callers that do not share an execution context. */
export function createNativeTelemetryContext(input: NativeTelemetryContextInput = {}): NativeTelemetryContext {
  const endedAt = input.endedAt ?? Date.now();
  const startedAt = input.startedAt ?? endedAt;
  const cascadeId = input.cascadeId ?? randomUUID();
  const trajectoryId = input.trajectoryId ?? randomUUID();
  const requestId = input.requestId ?? `agent/${cascadeId}/${endedAt}/${trajectoryId}/0`;
  const model = input.model ?? "";
  return {
    ...input,
    installation: getInstallationIdentity(input.accountKey ?? "default"),
    cascadeId,
    trajectoryId,
    conversationId: input.conversationId ?? cascadeId,
    requestId,
    requestTraceId: input.requestTraceId ?? outboundWireUuid(requestId, "request"),
    sessionId: input.sessionId ?? NATIVE_EMPTY_SESSION_ID,
    model,
    modelName: input.modelName ?? model,
    modelEnum: input.modelEnum ?? model,
    startedAt,
    endedAt,
    durationMs: input.durationMs ?? Math.max(0, endedAt - startedAt),
    outcome: input.outcome ?? "success",
  };
}
