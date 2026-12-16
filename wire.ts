import { z } from "zod";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";

type Json = z.infer<ReturnType<typeof z.json>>;

function isJson(value: unknown): value is Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) {
    for (const entry of value) if (!isJson(entry)) return false;
    return true;
  }
  const prototype = Object.getPrototypeOf(value);
  return (prototype === null || prototype === Object.prototype) && Object.values(value).every(isJson);
}

// Validate without Zod's record parser, which removes legal "__proto__" members.
export const json = z.custom<Json>(isJson);

export const envelope = z.looseObject({
  project: z.string(),
  requestId: z.string(),
  model: z.string(),
  userPromptId: z.string().optional(),
  enabledCreditTypes: z.array(z.union([z.string(), z.number()])).optional(),
  request: z.looseObject({
    labels: z.record(z.string(), z.string()),
    sessionId: z.string(),
    cacheControl: z.looseObject({ mode: z.union([z.string(), z.number()]).optional() }).optional(),
    generationConfig: z
      .looseObject({
        thinkingConfig: z
          .looseObject({ thinkingLevel: z.union([z.string(), z.number()]).optional() })
          .optional(),
        responseModalities: z.array(z.union([z.string(), z.number()])).optional(),
      })
      .optional(),
    toolConfig: z
      .looseObject({
        functionCallingConfig: z.looseObject({ mode: z.union([z.string(), z.number()]) }),
      })
      .optional(),
    tools: z
      .array(
        z.looseObject({
          functionDeclarations: z.array(z.looseObject({ parameters: json.optional() })),
        }),
      )
      .optional(),
  }),
});

// Embedded 2.31.0 content.proto enums. The native marshaler switches ALL
// protobuf enums to numbers for EXTRA_HIGH/MAX, including recursive Schema.
const thinkingLevels: Readonly<Record<string, number>> = {
  THINKING_LEVEL_UNSPECIFIED: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  MINIMAL: 4,
  EXTRA_HIGH: 5,
  MAX: 6,
  XHIGH: 7,
};
export const toolModes: Readonly<Record<string, number>> = {
  MODE_UNSPECIFIED: 0,
  AUTO: 1,
  ANY: 2,
  NONE: 3,
  COMPOSITIONAL: 4,
  VALIDATED: 5,
  TEST: 6,
};
const cacheModes = { MODE_UNSPECIFIED: 0, AUTO: 1, EXPLICIT: 2, OFF: 3 };
const modalities: Readonly<Record<string, number>> = {
  MODALITY_UNSPECIFIED: 0,
  TEXT: 1,
  IMAGE: 2,
  AUDIO: 3,
  VIDEO: 4,
};
const schemaTypes: Readonly<Record<string, number>> = {
  TYPE_UNSPECIFIED: 0,
  STRING: 1,
  NUMBER: 2,
  INTEGER: 3,
  BOOLEAN: 4,
  ARRAY: 5,
  OBJECT: 6,
  NULL: 7,
};

function enumNumber(table: Readonly<Record<string, number>>, name: string): number {
  const value = Object.hasOwn(table, name) ? table[name] : undefined;
  if (value === undefined) throw new ConfigurationError(`Unknown native protobuf enum: ${name}`);
  return value;
}

function dedupeRequired(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(dedupeRequired);
  if (schema === null || typeof schema !== "object") return schema;
  const result = { ...schema };
  if (Array.isArray(schema.required)) {
    const seen = new Set<string>();
    result.required = schema.required.filter((value) => {
      if (typeof value !== "string") return true;
      if (seen.has(value)) return false;
      seen.add(value);
      return true;
    });
  }
  for (const key of ["properties", "$defs", "definitions"]) {
    const value = schema[key];
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      result[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, dedupeRequired(child)]),
      );
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const value = schema[key];
    if (Array.isArray(value)) result[key] = value.map(dedupeRequired);
  }
  for (const key of ["items", "additionalProperties"]) {
    const value = schema[key];
    if (value !== undefined) result[key] = dedupeRequired(value);
  }
  return result;
}

function nativeSchema(schema: Json, numeric: boolean): Json {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return {};
  const result: Record<string, Json> = {};
  const properties = schema.properties;
  const hasProperties =
    properties !== null && typeof properties === "object" && !Array.isArray(properties);
  const items = schema.items;
  const hasItems = items !== null && typeof items === "object" && !Array.isArray(items);
  const type = typeof schema.type === "string" ? schema.type.toUpperCase() : "";
  const inferredType = schemaTypes[type]
    ? type
    : hasProperties
      ? "OBJECT"
      : hasItems
        ? "ARRAY"
        : "";
  if (inferredType) result.type = numeric ? enumNumber(schemaTypes, inferredType) : inferredType;
  for (const key of ["title", "description", "format", "pattern"]) {
    const value = schema[key];
    if (typeof value === "string" && value) result[key] = value;
  }
  if (schema.nullable === true) result.nullable = true;
  if (hasProperties) {
    const converted = Object.fromEntries(
      Object.entries(properties)
        .filter(([, value]) => value !== null && typeof value === "object" && !Array.isArray(value))
        .map(([key, value]) => [key, nativeSchema(value, numeric)]),
    );
    if (Object.keys(converted).length) result.properties = converted;
    if (Array.isArray(schema.required)) {
      const required = schema.required.filter(
        (value): value is string => typeof value === "string" && Object.hasOwn(converted, value),
      );
      if (required.length) result.required = [...new Set(required)];
    }
  }
  if (hasItems) result.items = nativeSchema(items, numeric);
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const values = schema.enum.flatMap((value): string[] => {
      if (typeof value === "string" || typeof value === "boolean") return [String(value)];
      if (typeof value !== "number") return [];
      const text = Object.is(value, -0) ? "-0" : String(value);
      const separator = text.indexOf("e");
      if (separator === -1) return [text];
      // Match Go FormatFloat('f', -1, 64), without exponent notation.
      const coefficient = text.slice(0, separator);
      const digits = coefficient.replace(/[-.]/g, "");
      const point = 1 + Number(text.slice(separator + 1));
      const expanded =
        point <= 0
          ? `0.${"0".repeat(-point)}${digits}`
          : point >= digits.length
            ? digits + "0".repeat(point - digits.length)
            : `${digits.slice(0, point)}.${digits.slice(point)}`;
      return [(value < 0 ? "-" : "") + expanded];
    });
    if (values.length) result.enum = values;
  }
  if (Object.hasOwn(schema, "default")) result.default = schema.default ?? null;
  if (Object.hasOwn(schema, "example")) result.example = schema.example ?? null;
  if (Array.isArray(schema.propertyOrdering)) {
    const ordering = schema.propertyOrdering.filter((value) => typeof value === "string");
    if (ordering.length) result.propertyOrdering = ordering;
  }
  for (const key of ["minimum", "maximum"]) {
    const value = schema[key];
    if (typeof value === "number" && value !== 0) result[key] = value;
  }
  const bounds = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"];
  for (const key of bounds) {
    const value = schema[key];
    if (typeof value !== "number") continue;
    const truncated = Math.trunc(value);
    if (truncated <= 0) continue;
    const bound = BigInt(truncated);
    const maxInt64 = 0x7fff_ffff_ffff_ffffn;
    result[key] = (bound > maxInt64 ? maxInt64 : bound).toString();
  }
  return result;
}

export function nativeWireRequest(
  payload: z.infer<typeof envelope>,
  toolSchema: "typed" | "json",
): z.infer<typeof envelope> {
  const generationConfig = { ...payload.request.generationConfig };
  const thinkingConfig = { ...generationConfig.thinkingConfig };
  const level = thinkingConfig.thinkingLevel;
  const numeric = level === "EXTRA_HIGH" || level === "MAX" || level === 5 || level === 6;
  if (numeric && typeof level === "string")
    thinkingConfig.thinkingLevel = enumNumber(thinkingLevels, level);
  else if (!numeric && typeof level === "number")
    thinkingConfig.thinkingLevel =
      Object.entries(thinkingLevels).find(([, value]) => value === level)?.[0] ?? level;
  generationConfig.thinkingConfig = thinkingConfig;
  if (numeric && generationConfig.responseModalities) {
    generationConfig.responseModalities = generationConfig.responseModalities.map((value) =>
      typeof value === "string" ? enumNumber(modalities, value) : value,
    );
  }
  // This CCPA builder does not assign sampling penalties or temperature.
  delete generationConfig.temperature;
  delete generationConfig.topP;
  delete generationConfig.topK;
  delete generationConfig.presencePenalty;
  const toolConfig = payload.request.toolConfig;
  const mode = toolConfig?.functionCallingConfig.mode;
  const cache = payload.request.cacheControl;
  const tools = payload.request.tools?.flatMap((tool) =>
    tool.functionDeclarations.map((declaration) => {
      const parameters = declaration.parameters;
      if (parameters !== null &&
        (typeof parameters !== "object" || Array.isArray(parameters)))
        throw new ConfigurationError("Native tool parameters must be an object or null");
      const response = declaration.responseJsonSchema;
      return {
        functionDeclarations: [{
          ...(declaration.name ? { name: declaration.name } : {}),
          ...(declaration.description ? { description: declaration.description } : {}),
          ...(declaration.cacheControl === undefined ? {} : { cacheControl: declaration.cacheControl }),
          ...(toolSchema === "json"
            ? parameters === null ? {} : { parametersJsonSchema: dedupeRequired(json.parse(parameters)) }
            : { parameters: nativeSchema(parameters ?? {}, numeric) }),
          ...(response === undefined ||
            (response !== null && typeof response === "object" &&
              !Array.isArray(response) && !Object.keys(response).length)
            ? {}
            : { responseJsonSchema: dedupeRequired(json.parse(response)) }),
        }],
      };
    }),
  );
  const result = {
    ...payload,
    request: {
      ...payload.request,
      ...(numeric && typeof cache?.mode === "string"
        ? { cacheControl: { ...cache, mode: enumNumber(cacheModes, cache.mode) } }
        : {}),
      generationConfig,
      ...(tools === undefined ? {} : { tools }),
      ...(toolConfig === undefined
        ? {}
        : {
            toolConfig: {
              ...toolConfig,
              functionCallingConfig: {
                ...toolConfig.functionCallingConfig,
                mode:
                  numeric && typeof mode === "string"
                    ? enumNumber(toolModes, mode)
                    : toolConfig.functionCallingConfig.mode,
              },
            },
          }),
    },
  };
  // Explicitly cleared by native StreamGenerateContent. AI-credit spending
  // is opt-in in Antigravity; this extension has no such opt-in source.
  delete result.userPromptId;
  delete result.enabledCreditTypes;
  if (!tools?.length) delete result.request.tools;
  return result;
}
