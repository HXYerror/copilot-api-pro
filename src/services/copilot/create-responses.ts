import type { ServerSentEventMessage } from "fetch-event-stream"

import consola from "consola"
import { events } from "fetch-event-stream"

import type {
  ResponsesContentPart,
  ResponsesInputItem,
  ResponsesPayload,
  ResponsesResponse,
} from "~/routes/responses/types"

import { copilotHeaders, copilotBaseUrl } from "~/lib/api-config"
import { HTTPError } from "~/lib/error"
import { state } from "~/lib/state"

import type { UpstreamCaptureFn } from "./create-chat-completions"

// Re-export for ergonomics — handlers that only import from this module
// shouldn't need to dig into create-chat-completions.ts for the type.
export type { UpstreamCaptureFn } from "./create-chat-completions"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns true if any input item contains an `input_image` content part.
 * Handles both a top-level string input and an array of input items.
 */
export function inputHasImages(payload: ResponsesPayload): boolean {
  if (typeof payload.input === "string") return false

  return payload.input.some((item) => {
    if (item.type !== "message") return false
    if (typeof item.content === "string") return false
    return item.content.some(
      (part: ResponsesContentPart) => part.type === "input_image",
    )
  })
}

/**
 * Returns true if this looks like an agent/multi-turn call:
 * - any input item has role "assistant", OR
 * - any item has type "function_call_output", "function_call", or "reasoning"
 *   (reasoning items only appear when echoing back prior agentic turn context)
 */
export function isAgentCall(payload: ResponsesPayload): boolean {
  if (typeof payload.input === "string") return false

  return payload.input.some(
    (item: ResponsesInputItem) =>
      ("role" in item && item.role === "assistant")
      || item.type === "function_call_output"
      || item.type === "function_call"
      || item.type === "reasoning",
  )
}

interface SanitisedResponsesPayload {
  payload: ResponsesPayload
  removedEncryptedContent: boolean
}

/**
 * Copilot's encrypted reasoning content is bound to its short-lived API
 * token. Clients can legitimately retain it in a multi-turn Responses
 * history, but it becomes invalid as soon as that token rotates. Remove it
 * only at the Copilot provider boundary: reasoning IDs and summaries, normal
 * messages, function calls, and function call results must remain intact.
 */
export function sanitiseCopilotResponsesPayload(
  payload: ResponsesPayload,
): SanitisedResponsesPayload {
  if (typeof payload.input === "string") {
    return { payload, removedEncryptedContent: false }
  }

  const removedEncryptedContent = payload.input.some(
    (item) =>
      item.type === "reasoning" && Object.hasOwn(item, "encrypted_content"),
  )
  if (!removedEncryptedContent) {
    return { payload, removedEncryptedContent: false }
  }

  const input = payload.input.map((item) => {
    if (
      item.type !== "reasoning"
      || !Object.hasOwn(item, "encrypted_content")
    ) {
      return item
    }

    const { encrypted_content: _encryptedContent, ...reasoning } = item
    return reasoning
  })

  return { payload: { ...payload, input }, removedEncryptedContent: true }
}

/** A narrowly-scoped detector for Copilot's stale encrypted-reasoning 400. */
async function isEncryptedContentVerificationError(
  response: Response,
): Promise<boolean> {
  if (response.status !== 400) return false

  try {
    const errorText = (await response.clone().text()).toLowerCase()
    return (
      errorText.includes("invalid_encrypted_content")
      || (errorText.includes("encrypted content")
        && (errorText.includes("could not be verified")
          || errorText.includes("could not be decrypted")
          || errorText.includes("could not be parsed")))
    )
  } catch {
    return false
  }
}

function sendResponsesRequest(
  url: string,
  headers: Record<string, string>,
  payload: ResponsesPayload,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  })
}

// ---------------------------------------------------------------------------
// Service client
// ---------------------------------------------------------------------------

export const createResponses = async (
  payload: ResponsesPayload,
  onUpstream?: UpstreamCaptureFn,
): Promise<ResponsesResponse | AsyncIterable<ServerSentEventMessage>> => {
  if (!state.copilotToken) throw new Error("Copilot token not found")

  const enableVision = inputHasImages(payload)

  const initiator = isAgentCall(payload) ? "agent" : "user"

  const headers: Record<string, string> = {
    ...copilotHeaders(state, enableVision),
    "X-Initiator": initiator,
  }

  const url = `${copilotBaseUrl(state)}/responses`
  const sanitised = sanitiseCopilotResponsesPayload(payload)
  let upstreamPayload = sanitised.payload
  let response = await sendResponsesRequest(url, headers, upstreamPayload)

  // The normal path already removes token-bound ciphertext before the first
  // request. Keep one constrained retry as a guard for malformed/replayed
  // histories that still trigger Copilot's exact encrypted-content failure.
  // Never retry unrelated 400s or issue more than this one additional call.
  if (
    sanitised.removedEncryptedContent
    && (await isEncryptedContentVerificationError(response))
  ) {
    consola.warn(
      "[responses] Copilot rejected encrypted reasoning content; retrying once without it",
    )
    upstreamPayload = sanitiseCopilotResponsesPayload(payload).payload
    response = await sendResponsesRequest(url, headers, upstreamPayload)
  }

  // Trace upstream-leg capture (task #25). Error bodies are captured too —
  // they're small and tell us why upstream rejected the request.
  if (onUpstream) {
    try {
      const responseBody =
        upstreamPayload.stream ? undefined : await response.clone().text()
      onUpstream({
        req: { method: "POST", url, headers, body: upstreamPayload },
        res: {
          status: response.status,
          headers: response.headers,
          body: responseBody,
        },
      })
    } catch (err) {
      consola.warn(`[trace] upstream capture failed: ${String(err)}`)
    }
  }

  if (!response.ok) {
    consola.error("Failed to create responses", response)
    throw new HTTPError("Failed to create responses", response)
  }

  if (upstreamPayload.stream) {
    return events(response)
  }

  return (await response.json()) as ResponsesResponse
}
