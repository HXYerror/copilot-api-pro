import { z } from "zod"

import type { TelemetryUsage } from "~/middleware/telemetry"
import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
  ContentPart,
  Message,
  ToolCall,
} from "~/services/copilot/create-chat-completions"

import { readCopilotUsage } from "~/lib/copilot-usage"

const object = z.record(z.string(), z.unknown())
const image = z.strictObject({
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  data: z.base64(),
})
const part = z.union([
  z.strictObject({
    text: z.string(),
    thought: z.boolean().optional(),
    thoughtSignature: z.string().optional(),
  }),
  z.strictObject({ inlineData: image }),
  z.strictObject({
    functionCall: z.object({
      id: z.string().optional(),
      name: z.string(),
      args: object.optional(),
    }),
    thoughtSignature: z.string().optional(),
  }),
  z.strictObject({
    functionResponse: z.object({
      id: z.string().optional(),
      name: z.string(),
      response: object,
      parts: z.array(z.strictObject({ inlineData: image })).optional(),
    }),
  }),
])
const content = z.object({
  role: z.enum(["user", "model"]).optional(),
  parts: z.array(part).min(1),
})
const declaration = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  parameters: object.optional(),
  parametersJsonSchema: object.optional(),
})

export const geminiRequest = z.object({
  contents: z.array(content).min(1),
  systemInstruction: z
    .object({ parts: z.array(z.object({ text: z.string() })).min(1) })
    .optional(),
  generationConfig: z
    .object({
      maxOutputTokens: z.number().int().positive().optional(),
      temperature: z.number().optional(),
      topP: z.number().optional(),
      stopSequences: z.array(z.string()).optional(),
      candidateCount: z.literal(1).optional(),
      thinkingConfig: z
        .object({ includeThoughts: z.boolean().optional() })
        .optional(),
      responseMimeType: z.enum(["text/plain", "application/json"]).optional(),
      responseSchema: z.never().optional(),
      responseJsonSchema: z.never().optional(),
    })
    .optional(),
  tools: z
    .array(
      z.looseObject({ functionDeclarations: z.array(declaration).optional() }),
    )
    .optional(),
  toolConfig: z
    .object({
      functionCallingConfig: z
        .object({
          mode: z.enum(["AUTO", "NONE", "ANY", "MODE_UNSPECIFIED"]).optional(),
          allowedFunctionNames: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  cachedContent: z.never().optional(),
})

export class GeminiTranslationError extends Error {}

function imagePart(value: z.infer<typeof image>): ContentPart {
  return {
    type: "image_url",
    image_url: { url: `data:${value.mimeType};base64,${value.data}` },
  }
}

// Gemini's OpenAPI-style Schema uses upper-case enums, and its UI-only
// property ordering is not part of the upstream JSON Schema.
function schema(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const {
    propertyOrdering: _,
    nullable,
    ...out
  } = value as Record<string, unknown>
  if (typeof out.type === "string") {
    const type = out.type.toLowerCase()
    out.type = nullable === true ? [type, "null"] : type
  }
  if (out.properties && typeof out.properties === "object") {
    out.properties = Object.fromEntries(
      Object.entries(out.properties).map(([k, v]) => [k, schema(v)]),
    )
  }
  for (const key of ["items", "additionalProperties"]) {
    if (out[key] !== undefined) out[key] = schema(out[key])
  }
  for (const key of ["anyOf", "allOf", "oneOf"]) {
    if (Array.isArray(out[key])) out[key] = out[key].map((item) => schema(item))
  }
  return out
}

// The ordered replay keeps outstanding tool IDs and associated images
// together across content boundaries.
// eslint-disable-next-line complexity, max-lines-per-function
function translateContents(
  input: z.infer<typeof geminiRequest>,
): Array<Message> {
  const messages: Array<Message> = []
  const pending = new Map<string, string>()
  const used = new Set<string>()
  const resultImages: Array<ContentPart> = []
  if (input.systemInstruction) {
    messages.push({
      role: "system",
      content: input.systemInstruction.parts.map((p) => p.text).join("\n"),
    })
  }
  for (const [turn, item] of input.contents.entries()) {
    const role = item.role === "model" ? "assistant" : "user"
    const parts: Array<ContentPart> = []
    const calls: Array<ToolCall> = []
    const results: Array<Message> = []
    if (
      item.parts.some((p) => "functionCall" in p)
      && item.parts.some((p) => "functionResponse" in p)
    ) {
      throw new GeminiTranslationError(
        "Function calls and responses must be separate contents",
      )
    }
    for (const [index, p] of item.parts.entries()) {
      if ("text" in p) {
        if (!p.thought) parts.push({ type: "text", text: p.text })
      } else if ("inlineData" in p) {
        if (role !== "user")
          throw new GeminiTranslationError(
            "Images must be provided in user content",
          )
        parts.push(imagePart(p.inlineData))
      } else if ("functionCall" in p) {
        if (role !== "assistant")
          throw new GeminiTranslationError(
            "Function calls must be model content",
          )
        const call = p.functionCall
        let id = call.id || `gemini_call_${turn}_${index}`
        while (!call.id && used.has(id)) id += "_"
        if (used.has(id))
          throw new GeminiTranslationError("Duplicate function call ID")
        used.add(id)
        pending.set(id, call.name)
        calls.push({
          id,
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.args ?? {}),
          },
        })
      } else {
        // AGY replays tool results with role "model"; identify them by part
        // type and the matching call, not by the enclosing content role.
        const result = p.functionResponse
        const id =
          result.id
          || [...pending].find(([, name]) => name === result.name)?.[0]
        if (!id || pending.get(id) !== result.name)
          throw new GeminiTranslationError(
            "Function response does not match a pending call",
          )
        pending.delete(id)
        results.push({
          role: "tool",
          tool_call_id: id,
          content: JSON.stringify(result.response),
        })
        if (result.parts?.length) {
          resultImages.push(
            {
              type: "text",
              text: `Images returned by the tool ${result.name}:`,
            },
            ...result.parts.map((x) => imagePart(x.inlineData)),
          )
        }
      }
    }
    messages.push(...results)
    if (
      pending.size > 0
      && parts.length > 0
      && (role === "user" || calls.length === 0)
    ) {
      throw new GeminiTranslationError(
        "All pending function calls must be answered before user content",
      )
    }
    if (pending.size === 0 && resultImages.length > 0) {
      messages.push({ role: "user", content: resultImages.splice(0) })
    }
    if (parts.length > 0 || calls.length > 0) {
      const content =
        parts.some((p) => p.type === "image_url") ? parts : (
          parts.map((p) => (p.type === "text" ? p.text : "")).join("\n")
        )
      messages.push({
        role,
        content: parts.length > 0 ? content : null,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      })
    }
  }
  if (pending.size > 0)
    throw new GeminiTranslationError("Missing function responses")
  if (!messages.some((m) => m.role !== "system"))
    throw new GeminiTranslationError("No visible conversation content")
  return messages
}

function toolChoice(
  mode: string | undefined,
  functions: Array<z.infer<typeof declaration>>,
): ChatCompletionsPayload["tool_choice"] {
  if (mode === "NONE") return "none"
  if (mode !== "ANY") return undefined
  if (functions.length === 1)
    return { type: "function", function: { name: functions[0].name } }
  return "required"
}

function translateTools(
  input: z.infer<typeof geminiRequest>,
): Pick<ChatCompletionsPayload, "tools" | "tool_choice"> {
  const calling = input.toolConfig?.functionCallingConfig
  if (
    input.tools?.some((t) =>
      Object.keys(t).some((k) => k !== "functionDeclarations"),
    )
  ) {
    throw new GeminiTranslationError(
      "Only client-side function declarations are supported",
    )
  }
  const declarations =
    input.tools?.flatMap((t) => t.functionDeclarations ?? []) ?? []
  const allowed = calling?.allowedFunctionNames
  const functions =
    allowed?.length ?
      declarations.filter((d) => allowed.includes(d.name))
    : declarations
  if ((calling?.mode === "ANY" || allowed?.length) && functions.length === 0) {
    throw new GeminiTranslationError("No permitted function declarations")
  }
  if (functions.length === 0) return {}
  return {
    tools: functions.map((d) => ({
      type: "function",
      function: {
        name: d.name,
        description: d.description,
        parameters: d.parametersJsonSchema
          ?? (schema(d.parameters) as Record<string, unknown> | undefined) ?? {
            type: "object",
            properties: {},
          },
      },
    })),
    tool_choice: toolChoice(calling?.mode, functions),
  }
}

export function toChatPayload(
  model: string,
  input: z.infer<typeof geminiRequest>,
): ChatCompletionsPayload {
  const config = input.generationConfig
  return {
    model,
    messages: translateContents(input),
    max_completion_tokens: config?.maxOutputTokens,
    temperature: config?.temperature,
    top_p: config?.topP,
    stop: config?.stopSequences,
    response_format:
      config?.responseMimeType === "application/json" ?
        { type: "json_object" }
      : undefined,
    ...translateTools(input),
  }
}

export function geminiFinish(reason: string) {
  switch (reason) {
    case "stop":
    case "tool_calls": {
      return "STOP"
    }
    case "length": {
      return "MAX_TOKENS"
    }
    case "content_filter": {
      return "SAFETY"
    }
    default: {
      return "OTHER"
    }
  }
}

export function geminiToolPart(call: ToolCall) {
  const parsed = object.safeParse(
    JSON.parse(call.function.arguments || "{}") as unknown,
  )
  if (!parsed.success)
    throw new Error("Copilot returned invalid function arguments")
  return {
    functionCall: { id: call.id, name: call.function.name, args: parsed.data },
  }
}

export function geminiUsage(usage: TelemetryUsage) {
  const thoughts = usage.reasoning_tokens
  const output = usage.completion_tokens
  return {
    promptTokenCount: usage.prompt_tokens,
    candidatesTokenCount:
      output === undefined ? undefined : Math.max(0, output - (thoughts ?? 0)),
    totalTokenCount: usage.total_tokens,
    cachedContentTokenCount: usage.cache_read_tokens,
    thoughtsTokenCount: thoughts,
  }
}

export function toGeminiResponse(
  response: ChatCompletionResponse,
  includeThoughts = false,
) {
  const choice = response.choices.at(0)
  if (!choice || ["error", "unknown"].includes(choice.finish_reason))
    return undefined
  const parts: Array<object> = []
  const thought =
    choice.message.reasoning_text || choice.message.reasoning_content
  if (includeThoughts && thought) parts.push({ text: thought, thought: true })
  if (typeof choice.message.content === "string" && choice.message.content)
    parts.push({ text: choice.message.content })
  for (const call of choice.message.tool_calls ?? [])
    parts.push(geminiToolPart(call))
  return {
    candidates: [
      {
        index: 0,
        content: { role: "model", parts },
        finishReason: geminiFinish(choice.finish_reason),
      },
    ],
    modelVersion: response.model,
    usageMetadata: geminiUsage(readCopilotUsage(response)),
  }
}
