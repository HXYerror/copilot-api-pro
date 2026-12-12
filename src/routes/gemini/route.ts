import type { ContentfulStatusCode } from "hono/utils/http-status"

import consola from "consola"
import { Hono, type Context } from "hono"
import { streamSSE } from "hono/streaming"

import type { TelemetryVar } from "~/middleware/telemetry"
import type { TraceVar } from "~/middleware/trace"

import { awaitApproval } from "~/lib/approval"
import { getConfig } from "~/lib/config-store"
import { readCopilotUsage } from "~/lib/copilot-usage"
import { HTTPError } from "~/lib/error"
import { getModelMode } from "~/lib/model-routing"
import { checkRateLimit } from "~/lib/rate-limit"
import { withKeepalive } from "~/lib/sse-keepalive"
import { state } from "~/lib/state"
import { isModelAllowed } from "~/middleware/auth"
import {
  createChatCompletions,
  type ChatCompletionsPayload,
  type UpstreamCaptureFn,
} from "~/services/copilot/create-chat-completions"

import { fitGeminiImageBudget, GeminiBodyLimitError } from "./image-budget"
import { geminiStream } from "./stream"
import {
  GeminiTranslationError,
  geminiRequest,
  toChatPayload,
  toGeminiResponse,
} from "./translation"

type GeminiEnv = {
  Variables: TelemetryVar
    & Pick<TraceVar, "trace_meta"> & {
      trace_capture_upstream?: UpstreamCaptureFn
    }
}
type GeminiContext = Context<GeminiEnv>

export const geminiRoutes = new Hono<GeminiEnv>()

const errorNames: Partial<Record<number, string>> = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  413: "RESOURCE_EXHAUSTED",
  429: "RESOURCE_EXHAUSTED",
  499: "CANCELLED",
  500: "INTERNAL",
  502: "UNAVAILABLE",
  503: "UNAVAILABLE",
  504: "DEADLINE_EXCEEDED",
}

function geminiError(code: number, message: string) {
  return { error: { code, status: errorNames[code] ?? "UNKNOWN", message } }
}

function errorResponse(
  c: GeminiContext,
  code: ContentfulStatusCode,
  message: string,
) {
  return c.json(geminiError(code, message), code)
}

function resolveGeminiAlias(c: GeminiContext, alias: string) {
  const { models } = getConfig()
  // The model is explicit in the URL. Never silently serve a different
  // default model when the caller's Gemini alias is not configured.
  const entry = Object.hasOwn(models, alias) ? models[alias] : undefined
  if (!entry?.enabled || !/^gemini(?:-|$)/i.test(entry.upstream)) {
    return errorResponse(
      c,
      404,
      "Configure an enabled Gemini model alias for this endpoint",
    )
  }
  if (!isModelAllowed(c.get("key").allowed_models, alias)) {
    return errorResponse(
      c,
      403,
      "This API key is not allowed to use the requested model",
    )
  }
  if (getModelMode(entry.upstream) !== "chat") {
    return errorResponse(
      c,
      400,
      "The selected model does not support upstream Chat Completions",
    )
  }
  c.set("client_requested_model", alias)
  c.set("effective_model", alias)
  c.set("upstream_model", entry.upstream)
  return entry.upstream
}

geminiRoutes.get("/", (c) => {
  const allowed = c.get("key").allowed_models
  const catalog = state.models?.data
  const byId = new Map(catalog?.map((model) => [model.id, model]))
  const models = Object.entries(getConfig().models).flatMap(
    ([alias, entry]) => {
      if (
        !entry.enabled
        || !/^[\w.-]+$/.test(alias)
        || !/^gemini(?:-|$)/i.test(entry.upstream)
        || !isModelAllowed(allowed, alias)
        || getModelMode(entry.upstream) !== "chat"
      )
        return []
      const upstream = byId.get(entry.upstream)
      if (catalog && !upstream) return []
      const limits = upstream?.capabilities.limits
      return [
        {
          name: `models/${alias}`,
          baseModelId: alias,
          displayName: alias,
          version: upstream?.version,
          inputTokenLimit: limits?.max_prompt_tokens,
          outputTokenLimit: limits?.max_output_tokens,
          supportedGenerationMethods: [
            "generateContent",
            "streamGenerateContent",
          ],
        },
      ]
    },
  )
  return c.json({ models })
})

async function generate(c: GeminiContext, model: string, stream: boolean) {
  const raw: unknown = await c.req.json().catch(() => undefined)
  const input = geminiRequest.safeParse(raw)
  if (!input.success) {
    return errorResponse(
      c,
      400,
      "Unsupported Gemini request: expected text, inline images or function parts",
    )
  }
  await checkRateLimit(state)
  if (state.manualApprove) await awaitApproval()

  const includeThoughts =
    input.data.generationConfig?.thinkingConfig?.includeThoughts
  const payload = toChatPayload(model, input.data)
  if (stream) return generateStream(c, payload, includeThoughts)
  const response = await createChatCompletions(
    payload,
    c.get("trace_capture_upstream"),
    { prepareBody: prepareBody(c) },
  )
  if (Symbol.asyncIterator in response)
    return errorResponse(c, 502, "Copilot returned an unexpected stream")
  c.set("usage", readCopilotUsage(response))
  const body = toGeminiResponse(response, includeThoughts)
  if (!body)
    return errorResponse(c, 502, "Copilot returned no compatible candidate")
  return c.json(body)
}

function prepareBody(c: GeminiContext, signal = c.req.raw.signal) {
  return async (payload: ChatCompletionsPayload, body: string) => {
    const prepared = await fitGeminiImageBudget(payload, body, signal)
    if (prepared.compression) {
      c.set("trace_meta", {
        ...c.get("trace_meta"),
        gemini_image_compression: prepared.compression,
      })
    }
    return prepared
  }
}

type StreamFailure = NonNullable<TelemetryVar["stream_failure"]>

function classifyStreamFailure(
  error: unknown,
  {
    cancelled,
    timedOut,
    receivedHeaders,
  }: {
    cancelled: boolean
    timedOut: boolean
    receivedHeaders: boolean
  },
): StreamFailure {
  if (cancelled) return { status: 499, tag: "client_aborted" }
  if (timedOut) return { status: 504, tag: "upstream_header_timeout" }
  if (error instanceof GeminiBodyLimitError)
    return { status: 413, tag: "payload_too_large" }
  if (error instanceof HTTPError)
    return { status: error.response.status, tag: "upstream_http_error" }
  return {
    status: 502,
    tag:
      receivedHeaders ? "upstream_stream_error" : "upstream_connection_error",
  }
}

function streamErrorMessage(error: unknown, failure: StreamFailure) {
  if (error instanceof GeminiBodyLimitError) return error.message
  if (error instanceof HTTPError) return upstreamErrorMessage(error)
  if (failure.status === 504) return "Timed out waiting for Copilot response"
  if (failure.tag === "upstream_connection_error")
    return "Could not connect to Copilot"
  return "Invalid or incomplete Copilot stream"
}

async function upstreamErrorMessage(error: HTTPError) {
  const body = (await error.response.json().catch(() => undefined)) as
    | { error?: { message?: unknown } }
    | undefined
  const message = body?.error?.message
  return typeof message === "string" ? message : error.message
}

function generateStream(
  c: GeminiContext,
  payload: ChatCompletionsPayload,
  includeThoughts?: boolean,
) {
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const abort = new AbortController()
  const signal = AbortSignal.any([c.req.raw.signal, abort.signal])
  const progress: {
    upstream_headers_ms?: number
    upstream_first_event_ms?: number
    downstream_first_event_ms?: number
    outcome?: "completed" | "downstream_cancelled" | "stream_error"
  } = {}
  c.set("trace_meta", { ...c.get("trace_meta"), gemini_stream: progress })
  c.res = streamSSE(c, async (output) => {
    // Use a separate timer for the header phase so it cannot kill a
    // healthy stream that keeps producing events after two minutes.
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), 120_000)
    const fetchSignal = AbortSignal.any([signal, deadline.signal])
    output.onAbort(() => {
      if (!progress.outcome) {
        progress.outcome = "downstream_cancelled"
        c.set("stream_failure", { status: 499, tag: "client_aborted" })
      }
      abort.abort()
    })
    await withKeepalive(output, async (touch) => {
      try {
        // A comment flushes HTTP headers on Bun without adding a fake
        // Gemini candidate to the stream consumed by AGY.
        const opening = output.write(": keepalive\n\n")
        void opening.catch(() => {})
        const response = await createChatCompletions(
          { ...payload, stream: true },
          c.get("trace_capture_upstream"),
          {
            stream: {
              signal: fetchSignal,
              onHeaders: () => {
                clearTimeout(timer)
                progress.upstream_headers_ms = elapsed()
              },
              onFirstEvent: () => {
                progress.upstream_first_event_ms = elapsed()
              },
            },
            prepareBody: prepareBody(c, fetchSignal),
          },
        )
        clearTimeout(timer)
        if (!(Symbol.asyncIterator in response))
          throw new Error("Copilot returned an unexpected response")
        await opening
        for await (const chunk of geminiStream(response, {
          model: payload.model,
          onUsage: (usage) => c.set("usage", usage),
          includeThoughts,
        })) {
          if (signal.aborted) break
          progress.downstream_first_event_ms ??= elapsed()
          await output.writeSSE({ data: JSON.stringify(chunk) })
          touch()
        }
        if (signal.aborted) throw signal.reason
        Object.assign(progress, { outcome: "completed" })
      } catch (error) {
        const failure = classifyStreamFailure(error, {
          cancelled: signal.aborted,
          timedOut: deadline.signal.aborted,
          receivedHeaders: progress.upstream_headers_ms !== undefined,
        })
        c.set("stream_failure", failure)
        progress.outcome =
          signal.aborted ? "downstream_cancelled" : "stream_error"
        if (!signal.aborted) {
          const message = await streamErrorMessage(error, failure)
          await output.writeSSE({
            data: JSON.stringify(geminiError(failure.status, message)),
          })
        }
      } finally {
        clearTimeout(timer)
        abort.abort()
      }
    })
  })
  // The upstream wait happens after committing the response. Intermediaries
  // must forward the short opening comment instead of coalescing it with
  // the first model event (which can arrive after the client's deadline).
  c.header("X-Accel-Buffering", "no")
  c.header("Cache-Control", "no-cache, no-transform")
  return c.res
}

async function handleGeminiError(c: GeminiContext, error: unknown) {
  if (error instanceof GeminiBodyLimitError) {
    return errorResponse(c, 413, error.message)
  }
  if (error instanceof GeminiTranslationError) {
    return errorResponse(c, 400, error.message)
  }
  if (error instanceof HTTPError) {
    return errorResponse(
      c,
      error.response.status as ContentfulStatusCode,
      await upstreamErrorMessage(error),
    )
  }
  consola.error("Gemini text request failed:", error)
  return errorResponse(c, 500, "Gemini text request failed")
}

geminiRoutes.post("/:operation", async (c) => {
  const match = /^([\w.-]+):(streamGenerateContent|generateContent)$/.exec(
    c.req.param("operation"),
  )
  if (!match) return errorResponse(c, 404, "Unsupported Gemini model operation")
  const model = resolveGeminiAlias(c, match[1])
  if (typeof model !== "string") return model
  try {
    return await generate(c, model, match[2] === "streamGenerateContent")
  } catch (error) {
    return await handleGeminiError(c, error)
  }
})
