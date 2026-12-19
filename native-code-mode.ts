import { z } from "zod";
import { toolModes } from "./wire";

const declaration = z.looseObject({
  name: z.string(),
  description: z.string().optional(),
  parameters: z.unknown().optional(),
  parametersJsonSchema: z.unknown().optional(),
});
const advertisedTools = z.array(z.looseObject({ functionDeclarations: z.array(declaration).optional() })).optional();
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

const catalogLine = /^Session tool names: ([^\r\n]+)\.$/m;

export function sessionTools(description: string) {
  return description.startsWith("One cell per call;")
    ? catalogLine.exec(description)?.[1]?.split(", ") ?? [] : [];
}

// Inventory lists all declarations. Guidance uses only the tools callable on this turn.
export function nativeToolView(
  request: object,
  hostName: (wireName: string) => string,
  wireName: (name: string) => string,
) {
  const tools = advertisedTools.safeParse("tools" in request ? request.tools : undefined);
  const declarations = tools.success
    ? (tools.data ?? []).flatMap(({ functionDeclarations }) => functionDeclarations ?? [])
    : undefined;
  // Project only the parsed copy so extension-owned payloads remain untouched.
  let projected;
  for (const tool of declarations ?? []) {
    if (hostName(tool.name) !== "eval" || !tool.description) continue;
    const names = sessionTools(tool.description);
    if (!names.length) continue;
    const line = "Session tool names: " + names.map(wireName).join(", ") + ".";
    const description = tool.description.replace(catalogLine, () => line);
    if (description === tool.description) continue;
    tool.description = description;
    projected = tools.data;
  }
  const config = toolConfig.safeParse("toolConfig" in request ? request.toolConfig : undefined);
  if (!declarations || !config.success) return { declarations, projected, guidance: "" };
  const calling = config.data?.functionCallingConfig;
  let allowed: readonly string[] | undefined;
  if (calling) {
    // EXTRA_HIGH and MAX serialize the same protobuf modes as numbers.
    const mode = typeof calling.mode === "string" ? toolModes[calling.mode] : calling.mode;
    if (mode === toolModes.ANY || mode === toolModes.VALIDATED) {
      if (calling.allowedFunctionNames?.length) allowed = calling.allowedFunctionNames;
    } else if (mode !== toolModes.AUTO) return { declarations, projected, guidance: "" };
  }
  const direct = new Map<string, z.infer<typeof declaration>>();
  for (const tool of declarations) {
    if (allowed && !allowed.includes(tool.name)) continue;
    direct.set(hostName(tool.name), tool);
  }
  return { declarations, projected, guidance: codeModeGuidance(direct, allowed === undefined, wireName) };
}

function codeModeGuidance(
  direct: ReadonlyMap<string, z.infer<typeof declaration>>,
  unrestricted: boolean,
  wireName: (name: string) => string,
): string {
  const cell = direct.get("eval");
  if (!cell) return "";
  const schema = cellSchema.safeParse(cell.parametersJsonSchema ?? cell.parameters);
  if (!schema.success) return "";
  const { language } = schema.data.properties;
  const js = supportsLanguage(language, "js");
  const python = supportsLanguage(language, "py");
  if (!js && !python) return "";

  const catalog = unrestricted ? sessionTools(cell.description ?? "") : [];
  const bridge = (host: string) => direct.get(host)?.name ?? (catalog.includes(wireName(host)) ? wireName(host) : undefined);
  const read = bridge("read");
  const command = bridge("bash");
  const task = bridge("task");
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
    `Use ${name} for ordinary tool calls starting with the first call on the first turn, even for a single read or search. Use await tool["name"](args) with the same tool names and argument schemas as the session catalog. Use those names in both JS and Python. Return only what you need.`,
    python && js
      ? 'Use language="js" by default for all bridge calls. Use language="py" only when the work needs a Python library, API, or existing Python kernel state.'
      : `Use language="${js ? "js" : "py"}" for bridge calls.`,
  ];
  if (js) {
    lines.push(
      `In JS ${name}, create a fresh signal per operation and pass it in the second argument. Use AbortController or AbortSignal.any() to cancel unnecessary work. Settle cancelled calls, preserve required evidence and never race mutations.`,
      read
        ? `JS ${read} returns .text, not .content. Example: print((await tool["${read}"]({path: "README.md", i: "Reading project overview"}, {signal: AbortSignal.timeout(10000)})).text);`
        : 'JS example: await tool["name"](args, {signal: AbortSignal.timeout(10000)})',
    );
  }
  if (command) lines.push(`Read mounted command help with await tool.${command}({"command": "<name> --help"}) inside ${name}.`);
  if (task) {
    lines.push(`Async workers: await tool.${task}(args) in ${name}. For usage accounting, run blocking workers only via ${worker ? `top-level ${worker}` : "a top-level worker tool"}. If unavailable, never substitute ${name}.`);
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
