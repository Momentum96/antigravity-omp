import { ProviderResponseError } from "@oh-my-pi/pi-ai/error";
import type { Content, GenerateContentResponse } from "@oh-my-pi/pi-ai/providers/google-shared";
import { z } from "zod";

type ContentPart = NonNullable<Content["parts"]>[number];
export type StreamingCall = NonNullable<ContentPart["functionCall"]> & { partialArgs?: unknown; willContinue?: unknown };
type PathKey = string | number;
type ArgumentLeaf = { value: string | number | boolean | null; open: boolean };
type ArgumentBranch = { kind: "object" | "array"; fields: Map<PathKey, ArgumentBranch | ArgumentLeaf> };

const partialArgument = z.object({
  jsonPath: z.string(),
  willContinue: z.boolean().optional(),
  stringValue: z.string().optional(),
  numberValue: z.number().optional(),
  boolValue: z.boolean().optional(),
  nullValue: z.null().optional(),
});
const partialArguments = z.array(partialArgument).optional();
const unsafeKeys = new Set(["__proto__", "constructor", "prototype"]);

function malformed(detail: string): never {
  throw new ProviderResponseError(`Invalid streamed function call: ${detail}`, { kind: "envelope" });
}

/** Accept concrete member and non-negative index selectors, not arbitrary JSONPath queries. */
function argumentPath(path: string): PathKey[] {
  if (path[0] !== "$") malformed("expected a rooted argument path");
  const selector = /\.([A-Za-z_\u0080-\u{10ffff}][A-Za-z_0-9\u0080-\u{10ffff}]*)|\[[\t\n\r ]*(?:(0|[1-9]\d*)|("(?:\\.|[^"\\])*")|'((?:\\.|[^'\\])*)')[\t\n\r ]*\]/uy;
  const keys: PathKey[] = [];
  selector.lastIndex = 1;
  while (selector.lastIndex < path.length) {
    const match = selector.exec(path);
    if (!match) malformed("expected a concrete argument path");
    const [, member, index, doubleQuoted, singleQuoted] = match;
    if (index !== undefined) {
      const key = Number(index);
      if (!Number.isSafeInteger(key)) malformed("invalid array index");
      keys.push(key);
      continue;
    }
    let key = member;
    if (key === undefined) {
      const encoded = doubleQuoted ?? `"${singleQuoted?.replace(/\\.|"/g, (token) => {
        if (token === "\\'") return "'";
        return token === '"' ? '\\"' : token;
      })}"`;
      try {
        key = JSON.parse(encoded) as string;
      } catch {
        malformed("invalid quoted argument path member");
      }
    }
    if (unsafeKeys.has(key)) malformed("unsafe argument path member");
    keys.push(key);
  }
  if (typeof keys[0] !== "string") malformed("expected an argument object member");
  return keys;
}

function appendArgument(root: ArgumentBranch, fragment: z.infer<typeof partialArgument>): void {
  const path = argumentPath(fragment.jsonPath);
  const values = [fragment.stringValue, fragment.numberValue, fragment.boolValue, fragment.nullValue]
    .filter((value) => value !== undefined);
  const value = values[0];
  const open = fragment.willContinue === true;
  if (values.length > 1 || (open && typeof value !== "string")) malformed("invalid argument fragment value");

  let branch = root;
  for (const [index, key] of path.entries()) {
    const existing = branch.fields.get(key);
    const nextKey = path[index + 1];
    if (nextKey === undefined) {
      if (existing) {
        if ("fields" in existing || !existing.open || typeof existing.value !== "string" ||
          (value !== undefined && typeof value !== "string")) malformed("conflicting argument fragments");
        existing.value += value ?? "";
        existing.open = open;
      } else {
        if (value === undefined) malformed("argument fragment has no value or open string");
        branch.fields.set(key, { value, open });
      }
      return;
    }
    const kind = typeof nextKey === "number" ? "array" : "object";
    if (existing) {
      if (!("fields" in existing) || existing.kind !== kind) malformed("conflicting argument paths");
      branch = existing;
    } else {
      const child: ArgumentBranch = { kind, fields: new Map() };
      branch.fields.set(key, child);
      branch = child;
    }
  }
}

function assembleObject(branch: ArgumentBranch): Record<string, unknown> {
  return Object.fromEntries([...branch.fields].map(([key, node]) => [key, assembleValue(node)]));
}

function assembleValue(node: ArgumentBranch | ArgumentLeaf): unknown {
  if (!("fields" in node)) {
    if (node.open) malformed("argument string ended before its final fragment");
    return node.value;
  }
  if (node.kind === "object") return assembleObject(node);
  // An index is only used to look up received fragments, never to size an array.
  const array: unknown[] = [];
  for (let index = 0; index < node.fields.size; index++) {
    const element = node.fields.get(index);
    if (!element) malformed("argument array has missing elements");
    array.push(assembleValue(element));
  }
  return array;
}

type PendingCall = { name: string; arguments: ArgumentBranch; signature?: string };

/** Normalize provider fragments before the shared decoder emits any tool events. */
export class StreamingFunctionCalls {
  #pending = new Map<string | undefined, PendingCall>();

  receive(response: GenerateContentResponse, restore: (call: StreamingCall) => void): void {
    const content = response.candidates?.[0]?.content;
    if (!content?.parts?.some((part) => part.functionCall)) return;
    content.parts = content.parts.flatMap((part) => {
      const call = part.functionCall;
      if (!call) return [part];
      const complete = this.#assembleCall(part, call);
      if (complete?.functionCall) {
        // Restore once before the SDK builds partial, delta and terminal events.
        restore(complete.functionCall);
        return [complete];
      }
      if (part.text === undefined) return [];
      // A wire part carrying text is still visible while its call is pending.
      const { functionCall: _call, thoughtSignature: _signature, ...text } = part;
      return [text];
    });
  }

  assertComplete(): void {
    if (this.#pending.size > 0)
      throw new ProviderResponseError("Cloud Code Assist stream ended before the final function call fragment", { kind: "incomplete-stream" });
  }

  #assembleCall(part: ContentPart, call: StreamingCall): ContentPart | undefined {
    let id = call.id || undefined;
    const parsed = partialArguments.safeParse(call.partialArgs);
    if (!parsed.success || (call.willContinue !== undefined && typeof call.willContinue !== "boolean"))
      malformed("invalid continuation fields");
    const fragments = parsed.data ?? [];
    const continued = call.willContinue === true;
    const streamed = continued || fragments.length > 0;
    // Gemini can omit both name and id after the opening frame.
    if (!id && !call.name && !this.#pending.has(undefined) && this.#pending.size === 1)
      id = this.#pending.keys().next().value;
    const pending = this.#pending.get(id);
    const name = pending?.name ?? call.name;
    if (!name) malformed("missing function name");
    if (!streamed) {
      // An independent named call without an ID need not wait for an anonymous stream to finish.
      const standalone = !id && call.name &&
        (call.args !== undefined || (call.partialArgs === undefined && call.willContinue === undefined));
      if (!pending || standalone) return part;
    }
    if (call.args && Object.keys(call.args).length > 0) malformed("cannot mix full and streamed arguments");
    if (call.name && call.name !== name) malformed("conflicting function name");

    const state: PendingCall = pending ?? { name, arguments: { kind: "object", fields: new Map() } };
    if (part.thoughtSignature && !state.signature) state.signature = part.thoughtSignature;
    for (const fragment of fragments) appendArgument(state.arguments, fragment);
    if (continued) {
      this.#pending.set(id, state);
      return undefined;
    }
    this.#pending.delete(id);
    return {
      ...part,
      functionCall: { name: state.name, ...(id ? { id } : {}), args: assembleObject(state.arguments) },
      ...(state.signature ? { thoughtSignature: state.signature } : {}),
    };
  }
}
