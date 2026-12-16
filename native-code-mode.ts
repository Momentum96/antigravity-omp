import { z } from "zod";
import { toolModes } from "./wire";

const declaration = z.object({
  name: z.string(),
  description: z.string().optional(),
  parameters: z.unknown().optional(),
  parametersJsonSchema: z.unknown().optional(),
});
const advertisedTools = z.array(z.object({ functionDeclarations: z.array(declaration).optional() })).optional();
const toolConfig = z.object({
  functionCallingConfig: z.object({
    mode: z.union([z.string(), z.number()]),
    allowedFunctionNames: z.array(z.string()).optional(),
  }).optional(),
}).optional();
const cellSchema = z.object({ properties: z.object({ language: z.unknown() }) });

// As in Superkit's Google carrier, only a whole system part belongs to code mode.
// Accept the legacy marker so an older Superkit block is replaced or removed.
export const standaloneCodeMode = /^<(?:antigravity-code-mode|omp-code-mode)>(?:(?!<\/?(?:antigravity-code-mode|omp-code-mode)>)[\s\S])*<\/(?:antigravity-code-mode|omp-code-mode)>$(?![\s\S])/;

function supportsLanguage(schema: unknown, language: "js" | "py"): boolean {
  if (!schema || typeof schema !== "object") return false;
  if ("const" in schema && schema.const === language) return true;
  if ("enum" in schema && Array.isArray(schema.enum) && schema.enum.includes(language)) return true;
  for (const branches of ["anyOf" in schema && schema.anyOf, "oneOf" in schema && schema.oneOf]) {
    if (Array.isArray(branches) && branches.some((branch: unknown) => supportsLanguage(branch, language))) return true;
  }
  return false;
}

// Inventory lists all declarations. Guidance uses only the tools callable on this turn.
export function nativeToolView(request: object, hostName: (wireName: string) => string) {
  const tools = advertisedTools.safeParse("tools" in request ? request.tools : undefined);
  const declarations = tools.success
    ? (tools.data ?? []).flatMap(({ functionDeclarations }) => functionDeclarations ?? [])
    : undefined;
  const config = toolConfig.safeParse("toolConfig" in request ? request.toolConfig : undefined);
  if (!declarations || !config.success) return { declarations, guidance: "" };
  const calling = config.data?.functionCallingConfig;
  let allowed: readonly string[] | undefined;
  if (calling) {
    // EXTRA_HIGH and MAX serialize the same protobuf modes as numbers.
    const mode = typeof calling.mode === "string" ? toolModes[calling.mode] : calling.mode;
    if (mode === toolModes.ANY || mode === toolModes.VALIDATED) {
      if (calling.allowedFunctionNames?.length) allowed = calling.allowedFunctionNames;
    } else if (mode !== toolModes.AUTO) return { declarations, guidance: "" };
  }
  const direct = new Map<string, z.infer<typeof declaration>>();
  for (const tool of declarations) {
    if (allowed && !allowed.includes(tool.name)) continue;
    const host = hostName(tool.name);
    // Contracted tools list their native route before their full host route.
    if (!direct.has(host)) direct.set(host, tool);
  }
  return { declarations, guidance: codeModeGuidance(direct, allowed === undefined) };
}

/** Adapt Superkit's code-mode guidance to outer wire names and the host's inner tool catalog. */
function codeModeGuidance(direct: ReadonlyMap<string, z.infer<typeof declaration>>, unrestricted: boolean): string {
  const cell = direct.get("eval");
  if (!cell) return "";
  const schema = cellSchema.safeParse(cell.parametersJsonSchema ?? cell.parameters);
  if (!schema.success) return "";
  const { language } = schema.data.properties;
  const js = supportsLanguage(language, "js");
  const python = supportsLanguage(language, "py");
  if (!js && !python) return "";

  const catalog = unrestricted && cell.description?.startsWith("One cell per call;")
    ? /^Session tool names: ([^\r\n]+)\.$/m.exec(cell.description)?.[1]?.split(", ") : undefined;
  const bridge = (name: string) => direct.has(name) || catalog?.includes(name);
  const worker = direct.get("task")?.name;
  const checklist = direct.get("todo")?.name;
  const shell = direct.get("bash")?.name;
  const editors = [direct.get("edit"), direct.get("apply_patch"), direct.get("write")]
    .flatMap((tool) => tool ? [tool.name] : []);
  if (shell) editors.push(`a write-class ${shell} command`);
  const outer = shell ? ` or outer ${shell} for a mounted command` : "";
  const name = cell.name;
  const lines = [
    "<antigravity-code-mode>",
    `Use ${name} for ordinary tool calls starting with the first call on the first turn, even for a single read or search. Use await tool["name"](args) with host tool names and schemas from the session catalog, not outer aliases. Return only what you need.`,
    python && js
      ? 'Use language="js" by default for all bridge calls. Use language="py" only when the work needs a Python library, API, or existing Python kernel state.'
      : `Use language="${js ? "js" : "py"}" for bridge calls.`,
  ];
  if (js) {
    lines.push(
      `In JS ${name}, create a fresh signal per operation and pass it in the second argument. Use AbortController or AbortSignal.any() to cancel unnecessary work. Settle cancelled calls, preserve required evidence and never race mutations.`,
      bridge("read")
        ? 'JS read returns .text, not .content. Example: print((await tool["read"]({path: "README.md", i: "Reading project overview"}, {signal: AbortSignal.timeout(10000)})).text);'
        : 'JS example: await tool["name"](args, {signal: AbortSignal.timeout(10000)})',
    );
  }
  if (bridge("bash")) lines.push(`Read mounted command help with await tool.bash({"command": "<name> --help"}) inside ${name}.`);
  if (bridge("task")) {
    lines.push(`Async workers: await tool.task(args) in ${name}. For usage accounting, run blocking workers only via ${worker ? `top-level ${worker}` : "a top-level worker tool"}. If unavailable, never substitute ${name}.`);
    if (worker && python && process.platform === "win32") {
      lines.push(`On Windows, finish the Python cell before passing kernel-defined tools to a worker via top-level ${worker} with \`tools\`. A running cell cannot serve those tools.`);
    }
  }
  const handoff = checklist ? `update the checklist via top-level ${checklist}, then ` : "";
  const write = editors.length ? editors.join(" or ") : "a write-class tool";
  lines.push(
    `For Prewalk handoff, ${handoff}make the first authorized change at the top level via ${write}. Then resume ${name}.`,
    `Use top-level calls when the host needs the outer result: human questions, native waits, session changes, attachments and plan or preview decisions (propose, resolve, reject). Use the direct tool when offered${outer}. Never dispatch a decision inside ${name}. Respect turn restrictions (including AutoLearn) even if ${name} is visible. Never bypass a denial.`,
    "</antigravity-code-mode>",
  );
  return lines.join("\n");
}
