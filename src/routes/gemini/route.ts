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
  type UpstreamCaptureFn,
} from "~/services/copilot/create-chat-completions"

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
  429: "RESOURCE_EXHAUSTED",
  500: "INTERNAL",
  502: "UNAVAILABLE",
  503: "UNAVAILABLE",
}

function errorResponse(
  c: GeminiContext,
  code: ContentfulStatusCode,
  message: string,
) {
  return c.json(
    { error: { code, status: errorNames[code] ?? "UNKNOWN", message } },
    code,
  )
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
  const started = performance.now()
  const elapsed = () => Math.round(performance.now() - started)
  const abort = new AbortController()
  const signal = AbortSignal.any([c.req.raw.signal, abort.signal])
  const progress: {
    upstream_first_event_ms?: number
    downstream_first_event_ms?: number
    outcome?: "completed" | "downstream_cancelled" | "stream_error"
  } = {}
  if (stream)
    c.set("trace_meta", { ...c.get("trace_meta"), gemini_stream: progress })
  const response = await createChatCompletions(
    {
      ...toChatPayload(model, input.data),
      ...(stream ? { stream: true } : {}),
    },
    c.get("trace_capture_upstream"),
    stream ?
      {
        signal,
        onFirstEvent: () => {
          progress.upstream_first_event_ms = elapsed()
        },
      }
    : undefined,
  )
  if (Symbol.asyncIterator in response) {
    return streamSSE(c, async (output) => {
      output.onAbort(() => {
        progress.outcome ??= "downstream_cancelled"
        abort.abort()
      })
      await withKeepalive(output, async (touch) => {
        try {
          for await (const chunk of geminiStream(response, {
            model,
            onUsage: (usage) => c.set("usage", usage),
            includeThoughts,
          })) {
            if (signal.aborted) break
            progress.downstream_first_event_ms ??= elapsed()
            await output.writeSSE({ data: JSON.stringify(chunk) })
            touch()
          }
          progress.outcome ??=
            signal.aborted ? "downstream_cancelled" : "completed"
        } catch {
          progress.outcome ??=
            signal.aborted ? "downstream_cancelled" : "stream_error"
          if (!signal.aborted)
            await output.writeSSE({
              data: JSON.stringify({
                error: {
                  code: 502,
                  status: "UNAVAILABLE",
                  message: "Invalid or incomplete Copilot stream",
                },
              }),
            })
        } finally {
          abort.abort()
        }
      })
    })
  }
  c.set("usage", readCopilotUsage(response))
  const body = toGeminiResponse(response, includeThoughts)
  if (!body)
    return errorResponse(c, 502, "Copilot returned no compatible candidate")
  return c.json(body)
}

async function handleGeminiError(c: GeminiContext, error: unknown) {
  if (error instanceof GeminiTranslationError) {
    return errorResponse(c, 400, error.message)
  }
  if (error instanceof HTTPError) {
    const body = (await error.response.json().catch(() => undefined)) as
      | { error?: { message?: unknown } }
      | undefined
    const message = body?.error?.message
    return errorResponse(
      c,
      error.response.status as ContentfulStatusCode,
      typeof message === "string" ? message : error.message,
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
