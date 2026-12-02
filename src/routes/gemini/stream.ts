import type { TelemetryUsage } from "~/middleware/telemetry"
import type {
  ChatCompletionChunk,
  ToolCall,
} from "~/services/copilot/create-chat-completions"

import { mergeUsageSnapshot, readChatChunkUsage } from "~/lib/copilot-usage"

import { geminiFinish, geminiToolPart, geminiUsage } from "./translation"

type Choice = ChatCompletionChunk["choices"][number]
type WireChunk = {
  error?: unknown
  model?: string
  choices?: Array<Omit<Choice, "delta"> & { delta?: Choice["delta"] }>
}

function parseChunk(data: string): WireChunk {
  const chunk = JSON.parse(data) as WireChunk
  if (
    chunk.error
    || ["error", "unknown"].includes(chunk.choices?.at(0)?.finish_reason ?? "")
  ) {
    throw new Error("Copilot returned a streaming error")
  }
  return chunk
}

function collectToolDeltas(
  tools: Map<number, ToolCall>,
  delta: Choice["delta"] | undefined,
) {
  for (const fragment of delta?.tool_calls ?? []) {
    const call = tools.get(fragment.index) ?? {
      id: "",
      type: "function",
      function: { name: "", arguments: "" },
    }
    if (fragment.id) call.id = fragment.id
    if (fragment.function?.name) call.function.name = fragment.function.name
    call.function.arguments += fragment.function?.arguments ?? ""
    tools.set(fragment.index, call)
  }
}

function completeToolParts(tools: Map<number, ToolCall>) {
  const parts = [...tools]
    .sort(([a], [b]) => a - b)
    .map(([, call]) => {
      if (!call.function.name)
        throw new Error("Copilot returned an unnamed function call")
      return geminiToolPart({
        ...call,
        id: call.id || `gemini_call_${crypto.randomUUID()}`,
      })
    })
  tools.clear()
  return parts
}

function textParts(
  delta: Choice["delta"] | undefined,
  includeThoughts?: boolean,
) {
  const parts: Array<{ text: string; thought?: true }> = []
  const thought = delta?.reasoning_text || delta?.reasoning_content
  if (includeThoughts && thought) parts.push({ text: thought, thought: true })
  if (delta?.content) parts.push({ text: delta.content })
  return parts
}

export async function* geminiStream(
  upstream: AsyncIterable<{ data?: string }>,
  {
    model,
    onUsage,
    includeThoughts,
  }: {
    model: string
    onUsage: (usage: TelemetryUsage) => void
    includeThoughts?: boolean
  },
) {
  const tools = new Map<number, ToolCall>()
  let usage: TelemetryUsage | undefined
  let finish: string | undefined
  let modelVersion = model
  const candidate = (parts: Array<object>, finishReason?: string) => ({
    candidates: [{ index: 0, content: { role: "model", parts }, finishReason }],
    modelVersion,
  })

  for await (const event of upstream) {
    if (!event.data) continue
    if (event.data === "[DONE]") break
    const chunk = parseChunk(event.data)
    if (chunk.model) modelVersion = chunk.model
    const next = readChatChunkUsage(chunk)
    if (Object.keys(next).length > 0) {
      usage = mergeUsageSnapshot(usage, next)
      onUsage(usage)
    }
    const choice = chunk.choices?.at(0)
    if (!choice) continue
    if (choice.finish_reason) finish = choice.finish_reason
    collectToolDeltas(tools, choice.delta)
    for (const part of textParts(choice.delta, includeThoughts))
      yield candidate([part])
    // Emit complete calls before the usage-only chunk, never partial JSON.
    if (finish && tools.size > 0) yield candidate(completeToolParts(tools))
  }
  if (!finish) throw new Error("Copilot stream ended without a final status")
  yield {
    ...candidate([], geminiFinish(finish)),
    ...(usage ? { usageMetadata: geminiUsage(usage) } : {}),
  }
}
