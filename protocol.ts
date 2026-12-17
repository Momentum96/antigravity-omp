import type { Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { z } from "zod";
import { NATIVE_EMPTY_SESSION_ID, outboundWireUuid } from "./native-wire-identity";
import { envelope } from "./wire";

export interface ProtocolContext {
  readonly model: Model | undefined;
  readonly sessionManager: {
    getSessionId(): string;
    getBranch(): readonly {
      readonly type: string;
      readonly message?: {
        readonly role: string;
        readonly provider?: string;
        readonly model?: string;
      };
    }[];
  };
}

/** Apply session labels to agy's modelapiccpa agent envelope. */
export function nativeAgentRequest(payload: unknown, context: ProtocolContext): unknown {
  if (
    context.model?.provider !== "google-antigravity" ||
    (context.model.kind !== undefined && context.model.kind !== "chat")
  ) {
    return payload;
  }
  const parsed = envelope.parse(payload);
  const requestId = parsed.requestId.split("/");
  const rawCascadeId = context.sessionManager.getSessionId();
  const cascadeId = outboundWireUuid(rawCascadeId, "cascade");
  const labels: Record<string, string> = { ...parsed.request.labels, cascade_id: cascadeId };
  const root = labels.root_cascade_id;
  const previousCascade = parsed.request.labels.cascade_id;
  // UUID shape alone isn't provenance: a host parent may itself be a v4.
  const replay = previousCascade === cascadeId && requestId[1] === cascadeId;
  if (!root || root === previousCascade || root === rawCascadeId || root === cascadeId)
    labels.root_cascade_id = cascadeId;
  else if (!replay || !z.uuidv4().safeParse(root).success)
    labels.root_cascade_id = outboundWireUuid(root, "cascade");
  requestId[1] = cascadeId;
  const previousTrajectory = requestId[3];
  if (labels.trajectory_id && previousTrajectory && previousTrajectory !== labels.trajectory_id) {
    requestId[3] = labels.trajectory_id;
    if (labels.request_id?.startsWith(`${previousTrajectory}-`))
      labels.request_id = labels.trajectory_id + labels.request_id.slice(previousTrajectory.length);
  }
  let usedClaude = labels.used_claude === "true";
  let usedClaudeConservative = labels.used_claude_conservative === "true";
  let usedNonGemini = labels.used_non_gemini_model === "true";
  for (const entry of context.sessionManager.getBranch()) {
    const message = entry.message;
    if (message?.role !== "assistant" || !message.provider || !message.model) continue;
    const identity = classifyModel(message.provider, message.model);
    usedClaude ||= identity.class === "anthropic";
    usedClaudeConservative ||= identity.class === "anthropic" || identity.class === "unknown";
    usedNonGemini ||= identity.class !== "gemini";
  }
  labels.used_claude = String(usedClaude);
  labels.used_claude_conservative = String(usedClaudeConservative);
  labels.used_non_gemini_model = String(usedNonGemini);
  // The CCPA agent adapter hashes an empty session-source slot with FNV-1a.
  // Confirmed in both Gemini and Claude agy 1.5.6 request captures.
  const sessionId = NATIVE_EMPTY_SESSION_ID;
  return {
    ...parsed,
    requestId: requestId.join("/"),
    request: {
      ...parsed.request,
      sessionId,
      labels: Object.fromEntries(Object.entries(labels).sort(([a], [b]) => a.localeCompare(b))),
    },
    // AGENT purpose enum 5 -> "agent".
    requestType: "agent",
  };
}
