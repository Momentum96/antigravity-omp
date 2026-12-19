import { isUsageLimitStatus, summarizeHtmlErrorBody } from "@oh-my-pi/pi-ai/error";

export function googleErrorMessage(text: string, response: Response): string {
  if (!text) return "Unknown error";
  let body: { error?: { message?: unknown; status?: unknown; details?: unknown } } | null;
  try {
    body = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return summarizeHtmlErrorBody(text, response.status, response.headers.get("content-type")) ?? text;
  }

  const { message, status, details } = body?.error ?? {};
  if (typeof message !== "string" || !message) return text;
  // OMP uses the RPC reason to distinguish a billing cap from a transient throttle.
  if (isUsageLimitStatus(response.status) && (status !== undefined || details !== undefined)) {
    return `${message} ${JSON.stringify({ error: { status, details } })}`;
  }
  return message;
}
