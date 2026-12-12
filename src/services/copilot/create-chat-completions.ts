import consola from "consola"
import { events } from "fetch-event-stream"

import { copilotHeaders, copilotBaseUrl } from "~/lib/api-config"
import { HTTPError } from "~/lib/error"
import { state } from "~/lib/state"
import { isNullish } from "~/lib/utils"

/**
 * Optional callback for capturing the proxy→Copilot leg of a request.
 * Set by the trace middleware on c.var when debug capture is active.
 * Undefined → no capture, zero overhead.
 */
export type UpstreamCaptureFn = (capture: {
  req: {
    method: string
    url: string
    headers: Record<string, string> | Headers
    body: unknown
  }
  res?: {
    status: number
    headers: Record<string, string> | Headers
    body: unknown
  }
}) => void

function sanitiseCopilotChatPayload(payload: ChatCompletionsPayload) {
  const {
    max_tokens: legacyLimit,
    max_completion_tokens: completionLimit,
    ...rest
  } = payload

  // These fields are mutually exclusive. Prefer the newer client field when
  // both are provided, but use the legacy wire field for Copilot Gemini.
  if (!isNullish(completionLimit) && !/^gemini(?:-|$)/i.test(payload.model)) {
    return { ...rest, max_completion_tokens: completionLimit }
  }

  const limit =
    completionLimit
    ?? legacyLimit
    ?? state.models?.data.find((model) => model.id === payload.model)
      ?.capabilities.limits.max_output_tokens

  return isNullish(limit) ? rest : { ...rest, max_tokens: limit }
}

function chatHeaders(payload: ChatCompletionsPayload): Record<string, string> {
  const enableVision = payload.messages.some(
    (x) =>
      typeof x.content !== "string"
      && x.content?.some((x) => x.type === "image_url"),
  )

  // Agent/user check for X-Initiator header
  // Determine if any message is from an agent ("assistant" or "tool")
  const isAgentCall = payload.messages.some((msg) =>
    ["assistant", "tool"].includes(msg.role),
  )

  // Build headers and add X-Initiator
  return {
    ...copilotHeaders(state, enableVision),
    "X-Initiator": isAgentCall ? "agent" : "user",
  }
}

export const createChatCompletions = async (
  payload: ChatCompletionsPayload,
  onUpstream?: UpstreamCaptureFn,
  options?: {
    stream?: {
      signal: AbortSignal
      onHeaders: () => void
      onFirstEvent: () => void
    }
    prepareBody?: (
      payload: ChatCompletionsPayload,
      body: string,
    ) => Promise<{ payload: ChatCompletionsPayload; body: string }>
  },
) => {
  if (!state.copilotToken) throw new Error("Copilot token not found")
  const { stream: streamOptions, prepareBody } = options ?? {}

  const headers = chatHeaders(payload)
  const sanitised = sanitiseCopilotChatPayload(payload)

  // Issue #34 (F3.A): for streaming requests, ask upstream to emit a final
  // chunk with usage stats so the telemetry middleware can record real token
  // counts.  Preserve caller intent — if the client already supplied
  // stream_options, don't overwrite their choice.
  // Older Copilot models may ignore this flag; in that case the stream
  // simply contains no usage chunk and we record usage_unknown=1.
  // https://github.com/ericc-ch/copilot-api/issues/34
  const upstreamPayload: ChatCompletionsPayload =
    payload.stream === true && payload.stream_options === undefined ?
      { ...sanitised, stream_options: { include_usage: true } }
    : sanitised

  const json = JSON.stringify(upstreamPayload)
  const prepared = (await prepareBody?.(upstreamPayload, json)) ?? {
    payload: upstreamPayload,
    body: json,
  }
  const url = `${copilotBaseUrl(state)}/chat/completions`
  const request = {
    method: "POST",
    url,
    headers,
    body: prepared.payload,
  }
  if (streamOptions) onUpstream?.({ req: request })
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: prepared.body,
    signal: streamOptions?.signal,
  })
  streamOptions?.onHeaders()

  const upstream = await captureChatResponse(response, {
    request,
    onUpstream,
    streamOptions,
    stream: payload.stream === true,
  })
  if (!upstream.ok) {
    consola.error("Failed to create chat completions", upstream)
    throw new HTTPError("Failed to create chat completions", upstream)
  }

  if (payload.stream) {
    if (streamOptions) return observeEvents(upstream, streamOptions)
    return events(upstream)
  }

  return (await upstream.json()) as ChatCompletionResponse
}

async function captureChatResponse(
  response: Response,
  {
    request,
    onUpstream,
    streamOptions,
    stream,
  }: {
    request: Parameters<UpstreamCaptureFn>[0]["req"]
    onUpstream?: UpstreamCaptureFn
    streamOptions?: { signal: AbortSignal }
    stream: boolean
  },
) {
  if (!onUpstream) return response
  let forward = response
  try {
    const { status, headers: responseHeaders } = response
    let responseBody: string | undefined
    let captured: string | undefined
    let truncated = false
    if (!stream || (streamOptions && !response.ok)) {
      responseBody = await response.clone().text()
    } else if (streamOptions && response.body) {
      // Tap the same stream the parser reads, not a tee. A trace snapshot
      // can read partial bytes immediately even if the client disconnects.
      const decoder = new TextDecoder()
      let remaining = 256 * 1024
      let buffer = ""
      captured = buffer
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const size = Math.min(chunk.byteLength, remaining)
            if (size > 0) {
              buffer += decoder.decode(chunk.subarray(0, size), {
                stream: true,
              })
              remaining -= size
              captured = buffer
            }
            if (chunk.byteLength > size) truncated = true
            controller.enqueue(chunk)
          },
          flush() {
            captured = buffer + decoder.decode()
          },
        }),
        { signal: streamOptions.signal },
      )
      forward = new Response(body, { status, headers: responseHeaders })
    }
    onUpstream({
      req: request,
      res: {
        status,
        headers: responseHeaders,
        get body() {
          if (captured === undefined) return responseBody
          return truncated ? `${captured}[TRUNCATED]` : captured
        },
      },
    })
  } catch (err) {
    consola.warn(`[trace] upstream capture failed: ${String(err)}`)
  }
  return forward
}

async function* observeEvents(
  response: Response,
  { signal, onFirstEvent }: { signal: AbortSignal; onFirstEvent: () => void },
) {
  let received = false
  for await (const event of events(response, signal)) {
    if (!received && event.data) {
      received = true
      onFirstEvent()
    }
    yield event
  }
}

// Streaming types

export interface ChatCompletionChunk {
  id: string
  object: "chat.completion.chunk"
  created: number
  model: string
  choices: Array<Choice>
  system_fingerprint?: string
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    prompt_tokens_details?: {
      cached_tokens: number
    }
    completion_tokens_details?: {
      accepted_prediction_tokens: number
      rejected_prediction_tokens: number
    }
  }
}

interface Delta {
  content?: string | null
  reasoning_content?: string | null
  reasoning_text?: string | null
  role?: "user" | "assistant" | "system" | "tool"
  tool_calls?: Array<{
    index: number
    id?: string
    type?: "function"
    function?: {
      name?: string
      arguments?: string
    }
  }>
}

interface Choice {
  index: number
  delta: Delta
  finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | null
  logprobs: object | null
}

// Non-streaming types

export interface ChatCompletionResponse {
  id: string
  object: "chat.completion"
  created: number
  model: string
  choices: Array<ChoiceNonStreaming>
  system_fingerprint?: string
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    prompt_tokens_details?: {
      cached_tokens: number
    }
  }
}

interface ResponseMessage {
  role: "assistant"
  content: string | null
  reasoning_content?: string | null
  reasoning_text?: string | null
  tool_calls?: Array<ToolCall>
}

interface ChoiceNonStreaming {
  index: number
  message: ResponseMessage
  logprobs: object | null
  finish_reason: "stop" | "length" | "tool_calls" | "content_filter"
}

// Payload types

export interface ChatCompletionsPayload {
  messages: Array<Message>
  model: string
  temperature?: number | null
  top_p?: number | null
  max_tokens?: number | null
  max_completion_tokens?: number | null
  stop?: string | Array<string> | null
  n?: number | null
  stream?: boolean | null
  /**
   * OpenAI-compatible streaming options.  Setting `include_usage = true` asks
   * upstream to emit a final SSE chunk with a top-level `usage` field so the
   * telemetry middleware can record token counts (issue #34).
   */
  stream_options?: { include_usage?: boolean } | null

  frequency_penalty?: number | null
  presence_penalty?: number | null
  logit_bias?: Record<string, number> | null
  logprobs?: boolean | null
  response_format?: { type: "json_object" } | null
  seed?: number | null
  tools?: Array<Tool> | null
  tool_choice?:
    | "none"
    | "auto"
    | "required"
    | { type: "function"; function: { name: string } }
    | null
  user?: string | null
  reasoning_effort?: "low" | "medium" | "high" | null
}

export interface Tool {
  type: "function"
  function: {
    name: string
    description?: string
    parameters: Record<string, unknown>
  }
}

export interface Message {
  role: "user" | "assistant" | "system" | "tool" | "developer"
  content: string | Array<ContentPart> | null

  name?: string
  tool_calls?: Array<ToolCall>
  tool_call_id?: string
}

export interface ToolCall {
  id: string
  type: "function"
  function: {
    name: string
    arguments: string
  }
}

export type ContentPart = TextPart | ImagePart

export interface TextPart {
  type: "text"
  text: string
}

export interface ImagePart {
  type: "image_url"
  image_url: {
    url: string
    detail?: "low" | "high" | "auto"
  }
}
