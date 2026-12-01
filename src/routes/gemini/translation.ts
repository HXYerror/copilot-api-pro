import { z } from "zod"

import type {
  ChatCompletionResponse,
  ChatCompletionsPayload,
} from "~/services/copilot/create-chat-completions"

import { readCopilotUsage } from "~/lib/copilot-usage"

const part = z.strictObject({
  text: z.string(),
  thought: z.boolean().optional(),
  thoughtSignature: z.string().optional(),
})
const content = z.object({
  role: z.enum(["user", "model"]).optional(),
  parts: z.array(part).min(1),
})

export const geminiTextRequest = z.object({
  contents: z.array(content).min(1),
  systemInstruction: content.optional(),
  generationConfig: z
    .object({
      maxOutputTokens: z.number().int().positive().optional(),
      temperature: z.number().optional(),
      topP: z.number().optional(),
      stopSequences: z.array(z.string()).optional(),
      candidateCount: z.literal(1).optional(),
      responseMimeType: z.literal("text/plain").optional(),
    })
    .optional(),
  // AGY advertises its tools even for plain prompts. Don't expose them
  // to upstream in the text bridge, and reject requests requiring a call.
  toolConfig: z
    .object({
      functionCallingConfig: z
        .object({
          mode: z.enum(["AUTO", "NONE", "MODE_UNSPECIFIED"]).optional(),
        })
        .optional(),
    })
    .optional(),
  cachedContent: z.never().optional(),
})

function visibleText(value: z.infer<typeof content>): string {
  return value.parts
    .filter((p) => !p.thought)
    .map((p) => p.text)
    .join("\n")
}

export function toChatPayload(
  model: string,
  input: z.infer<typeof geminiTextRequest>,
): ChatCompletionsPayload {
  const messages: ChatCompletionsPayload["messages"] = input.contents.map(
    (item) => ({
      role: item.role === "model" ? "assistant" : "user",
      content: visibleText(item),
    }),
  )
  if (input.systemInstruction) {
    messages.unshift({
      role: "system",
      content: visibleText(input.systemInstruction),
    })
  }
  const config = input.generationConfig
  return {
    model,
    messages,
    max_completion_tokens: config?.maxOutputTokens,
    temperature: config?.temperature,
    top_p: config?.topP,
    stop: config?.stopSequences,
  }
}

const finishReasons: Partial<
  Record<ChatCompletionResponse["choices"][number]["finish_reason"], string>
> = {
  stop: "STOP",
  length: "MAX_TOKENS",
  content_filter: "SAFETY",
}

export function toGeminiResponse(response: ChatCompletionResponse) {
  const choice = response.choices.at(0)
  if (!choice) return undefined

  const finishReason = finishReasons[choice.finish_reason]
  if (!finishReason) return undefined

  const usage = readCopilotUsage(response)
  return {
    candidates: [
      {
        index: 0,
        content: {
          role: "model",
          parts:
            typeof choice.message.content === "string" ?
              [{ text: choice.message.content }]
            : [],
        },
        finishReason,
      },
    ],
    modelVersion: response.model,
    usageMetadata: {
      promptTokenCount: usage.prompt_tokens,
      candidatesTokenCount: usage.completion_tokens,
      totalTokenCount: usage.total_tokens,
      cachedContentTokenCount: usage.cache_read_tokens,
    },
  }
}
