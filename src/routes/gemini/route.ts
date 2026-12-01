import type { ContentfulStatusCode } from "hono/utils/http-status"

import consola from "consola"
import { Hono, type Context } from "hono"

import type { TelemetryVar } from "~/middleware/telemetry"

import { awaitApproval } from "~/lib/approval"
import { getConfig } from "~/lib/config-store"
import { readCopilotUsage } from "~/lib/copilot-usage"
import { HTTPError } from "~/lib/error"
import { getModelMode } from "~/lib/model-routing"
import { checkRateLimit } from "~/lib/rate-limit"
import { state } from "~/lib/state"
import { isModelAllowed } from "~/middleware/auth"
import {
  createChatCompletions,
  type UpstreamCaptureFn,
} from "~/services/copilot/create-chat-completions"

import {
  geminiTextRequest,
  toChatPayload,
  toGeminiResponse,
} from "./translation"

type GeminiEnv = {
  Variables: TelemetryVar & { trace_capture_upstream?: UpstreamCaptureFn }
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

async function generate(c: GeminiContext, model: string, stream: boolean) {
  const raw: unknown = await c.req.json().catch(() => undefined)
  const input = geminiTextRequest.safeParse(raw)
  if (!input.success) {
    return errorResponse(
      c,
      400,
      "Expected Gemini text contents; tool execution and non-text parts are not supported",
    )
  }
  await checkRateLimit(state)
  if (state.manualApprove) await awaitApproval()

  const response = await createChatCompletions(
    toChatPayload(model, input.data),
    c.get("trace_capture_upstream"),
  )
  if (Symbol.asyncIterator in response) {
    return errorResponse(c, 502, "Expected a buffered Copilot completion")
  }
  c.set("usage", readCopilotUsage(response))
  const body = toGeminiResponse(response)
  if (!body)
    return errorResponse(c, 502, "Copilot returned no compatible candidate")
  if (!stream) return c.json(body)

  // Buffer one upstream completion and emit it as a Gemini SSE event.
  // An upstream non-2xx remains an HTTP error before any SSE bytes are sent.
  return c.body(`data: ${JSON.stringify(body)}\n\n`, 200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  })
}

async function handleGeminiError(c: GeminiContext, error: unknown) {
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
