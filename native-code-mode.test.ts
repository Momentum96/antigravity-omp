import { expect, test } from "bun:test";
import { streamSimple, type SimpleStreamOptions, type Tool } from "@oh-my-pi/pi-ai";
import { z } from "zod";
import { fixtureFetch, loadExtension } from "./extension-fixture";
import { envelope } from "./wire";

const cell = {
  name: "eval",
  description: "One cell per call; top-level state persists.\nSession tool names: read, bash, task.",
  parameters: { type: "object", properties: { language: { type: "string", enum: ["js", "py"] } } },
} satisfies Tool;
const stale = "<antigravity-code-mode>stale</antigravity-code-mode>";
const project = `Project rule: keep ${stale} as a literal.`;
const instruction = z.looseObject({ role: z.literal("user"), parts: z.array(z.looseObject({ text: z.string() })) });

async function send(
  tools: readonly Tool[],
  options: Pick<SimpleStreamOptions, "onPayload" | "toolChoice"> = {},
) {
  const { projected, payloadHook } = await loadExtension();
  const model = projected.find(({ id }) => id === "gemini-3.8-flash");
  if (!model || typeof payloadHook !== "function") throw new Error("Missing provider fixture");
  const token = "fixture-account-token";
  let body: unknown;
  const stream = streamSimple(model, {
    tools: [...tools],
    systemPrompt: [project],
    messages: [{ role: "user", content: stale, timestamp: 0 }],
  }, {
    ...options,
    apiKey: JSON.stringify({ token, projectId: "fixture-project" }),
    onPayload: async (payload) => {
      const hooked = await payloadHook({ payload }, {
        model, sessionManager: { getSessionId: () => "session", getBranch: () => [] },
      });
      return (await options.onPayload?.(hooked, model)) ?? hooked;
    },
    fetch: fixtureFetch({
      tokens: [token],
      async receive(_input, init) {
        body = await new Response(init?.body).json();
        return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    }),
  });
  expect(await stream.result()).toMatchObject({ stopReason: "stop" });
  const { request } = envelope.parse(body);
  return { ...request, systemInstruction: instruction.parse(request.systemInstruction) };
}

test("uses the same aliases for direct and bridge calls without changing user or project text", async () => {
  const tools = ["task", "todo", "bash", "read", "edit", "write"].map((name) => ({
    name, description: name, parameters: { type: "object" as const },
  }));
  const request = await send([cell, ...tools]);
  const names = request.tools?.flatMap(({ functionDeclarations }) => functionDeclarations.map(({ name }) => name));
  expect(names).toContain("run_workflow");
  expect(names).not.toContain("eval");
  expect(request).toHaveProperty("contents", [{ role: "user", parts: [{ text: stale }] }]);
  const { parts } = request.systemInstruction;
  expect(parts).toEqual([{ text: project }, { text: expect.stringMatching(/^<antigravity-code-mode>\n[\s\S]*\n<\/antigravity-code-mode>$/) }]);
  const text = parts[1]?.text;
  expect(text).not.toMatch(/\beval\b/);
  for (const name of ["run_workflow", "top-level invoke_subagent", "update_steps", "run_command", "tool.invoke_subagent", "tool.run_command", 'tool["read_file"]']) {
    expect(text).toContain(name);
  }
  expect(text?.match(/language="\w+"/g)).toEqual(['language="js"', 'language="py"']);
  expect(text).not.toMatch(/\bomp\b/i);
  expect(text).not.toContain("omp-code-mode");
});

test.each([
  { kernel: "js", language: { anyOf: [{ const: "js" }] } },
  { kernel: "py", language: { oneOf: [{ enum: ["py"] }] } },
])("updates a standalone stale block once using the final $kernel schema", async ({ kernel, language }) => {
  const parts = [{ text: project }, { text: stale, metadata: "keep" }, { text: stale }];
  const before = structuredClone(parts);
  const request = await send([cell], {
    onPayload: async (payload) => {
      const wire = envelope.parse(payload);
      const parameters = { properties: { language } };
      return { ...wire, request: {
        ...wire.request,
        tools: [{ functionDeclarations: [{ ...cell, name: "run_workflow", parameters }] }],
        systemInstruction: { role: "user", parts },
      } };
    },
  });
  const updated = request.systemInstruction.parts;
  expect(updated).toEqual([{ text: project }, { text: expect.any(String), metadata: "keep" }]);
  expect(updated[1]?.text.match(/language="\w+"/g)).toEqual([`language="${kernel}"`]);
  expect(updated[1]?.text.includes('tool["read_file"]')).toBe(kernel === "js");
  expect(updated[1]?.text).toContain("tool.run_command");
  expect(updated[1]?.text).not.toContain("top-level invoke_subagent");
  expect(parts).toEqual(before);
  const replay = await send([cell], { onPayload: (payload) => ({ ...envelope.parse(payload), request }) });
  expect(replay.systemInstruction).toEqual(request.systemInstruction);
});

test.each([
  { mode: "NONE", allowed: ["run_workflow"], callable: false },
  { mode: "ANY", allowed: ["run_command"], callable: false },
  { mode: "ANY", allowed: ["run_workflow"], callable: true },
  { mode: "VALIDATED", allowed: ["run_command"], callable: false },
  { mode: 3, allowed: [], callable: false },
  { mode: 5, allowed: ["run_workflow"], callable: true },
])("honors final mode $mode and allowed names $allowed", async ({ mode, allowed, callable }) => {
  const request = await send([cell, { name: "bash", description: "Shell", parameters: { type: "object" } }], {
    onPayload: (payload) => {
      const wire = envelope.parse(payload);
      return { ...wire, request: {
        ...wire.request,
        systemInstruction: { role: "user", parts: [{ text: project }, { text: stale }] },
        toolConfig: { functionCallingConfig: { mode, allowedFunctionNames: allowed } },
      } };
    },
  });
  const { parts } = request.systemInstruction;
  if (!callable) expect(parts).toEqual([{ text: project }]);
  else {
    expect(parts[1]?.text).toContain("run_workflow");
    expect(parts[1]?.text).not.toMatch(/tool\.bash|tool\.task|run_command|invoke_subagent/);
  }
});

test.each([
  { reason: "absent", tools: [] },
  { reason: "only a custom namesake", tools: [{ ...cell, name: "run_workflow" }] },
  { reason: "without a supported language", tools: [{ ...cell, parameters: { type: "object" as const } }] },
  { reason: "removed by a hook", tools: [cell] },
])("removes stale code mode when eval is $reason", async ({ reason, tools }) => {
  const request = await send(tools, {
    onPayload: (payload) => {
      const wire = envelope.parse(payload);
      return { ...wire, request: {
        ...wire.request,
        ...(reason === "removed by a hook" ? { tools: [] } : {}),
        systemInstruction: { role: "user", parts: [{ text: stale }, { text: project }] },
      } };
    },
  });
  expect(request.systemInstruction.parts).toEqual([{ text: project }]);
});

test("uses the unaliased eval when a custom run_workflow reserves the native name", async () => {
  const request = await send([{ ...cell, name: "run_workflow" }, cell]);
  const text = request.systemInstruction.parts[1]?.text;
  expect(text).toMatch(/\beval\b/);
  expect(text).not.toContain("run_workflow");
});

test("replaces a legacy code-mode part with the neutral tag", async () => {
  const legacy = "<omp-code-mode>stale</omp-code-mode>";
  const request = await send([cell], {
    onPayload: (payload) => {
      const wire = envelope.parse(payload);
      return { ...wire, request: {
        ...wire.request,
        systemInstruction: { role: "user", parts: [{ text: project }, { text: legacy }] },
      } };
    },
  });
  const { parts } = request.systemInstruction;
  expect(parts[0]).toEqual({ text: project });
  expect(parts[1]?.text).toMatch(/^<antigravity-code-mode>\n[\s\S]*\n<\/antigravity-code-mode>$/);
  expect(parts[1]?.text).not.toContain("omp-code-mode");
});

