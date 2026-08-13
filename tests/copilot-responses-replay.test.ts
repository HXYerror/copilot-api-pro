import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"

import type {
  ResponsesPayload,
  ResponsesResponse,
} from "../src/routes/responses/types"

import { HTTPError } from "../src/lib/error"
import { state } from "../src/lib/state"
import {
  createResponses,
  sanitiseCopilotResponsesPayload,
} from "../src/services/copilot/create-responses"

const originalFetch = globalThis.fetch

const mockResponseBody: ResponsesResponse = {
  id: "resp_test",
  object: "response",
  created_at: 1_700_000_000,
  model: "gpt-4o",
  status: "completed",
  output: [],
}

function payloadWithEncryptedReasoning(): ResponsesPayload {
  return {
    model: "gpt-4o",
    input: [
      {
        type: "reasoning",
        id: "rs_one",
        encrypted_content: "ciphertext-one",
        summary: [{ type: "summary_text", text: "kept summary" }],
      },
      {
        type: "reasoning",
        id: "rs_two",
        encrypted_content: "",
        status: "completed",
      },
      { type: "message", role: "user", content: "keep this message" },
      {
        type: "function_call",
        call_id: "call_1",
        name: "lookup",
        arguments: '{"query":"keep"}',
      },
      { type: "function_call_output", call_id: "call_1", output: "kept" },
    ],
  }
}

function responseFromFetchBody(body: string): {
  input: Array<Record<string, unknown>>
} {
  return JSON.parse(body) as { input: Array<Record<string, unknown>> }
}

beforeEach(() => {
  state.copilotToken = "test-token"
  state.vsCodeVersion = "1.99.0"
  state.accountType = "individual"
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("Copilot Responses encrypted reasoning replay", () => {
  test("strips only reasoning encrypted_content before the provider boundary", () => {
    const source = payloadWithEncryptedReasoning()
    const sanitised = sanitiseCopilotResponsesPayload(source)

    expect(sanitised.removedEncryptedContent).toBe(true)
    expect(sanitised.payload).not.toBe(source)
    expect(sanitised.payload.input).toEqual([
      {
        type: "reasoning",
        id: "rs_one",
        summary: [{ type: "summary_text", text: "kept summary" }],
      },
      { type: "reasoning", id: "rs_two", status: "completed" },
      { type: "message", role: "user", content: "keep this message" },
      {
        type: "function_call",
        call_id: "call_1",
        name: "lookup",
        arguments: '{"query":"keep"}',
      },
      { type: "function_call_output", call_id: "call_1", output: "kept" },
    ])
    expect(source.input[0]).toHaveProperty(
      "encrypted_content",
      "ciphertext-one",
    )
    expect(source.input[1]).toHaveProperty("encrypted_content", "")
  })

  test("sends the sanitised payload and retries the matching 400 once", async () => {
    const sentBodies: Array<{ input: Array<Record<string, unknown>> }> = []
    const fetchMock = mock((_url: string, options: { body: string }) => {
      sentBodies.push(responseFromFetchBody(options.body))
      if (sentBodies.length === 1) {
        return Promise.resolve(
          new Response(
            "The encrypted content token-bound-blob could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
            { status: 400 },
          ),
        )
      }
      return Promise.resolve(new Response(JSON.stringify(mockResponseBody)))
    })
    // @ts-expect-error – mock doesn't implement full fetch signature
    globalThis.fetch = fetchMock

    const response = await createResponses(payloadWithEncryptedReasoning())

    expect(response).toEqual(mockResponseBody)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(sentBodies).toHaveLength(2)
    for (const sentBody of sentBodies) {
      expect(sentBody.input[0]).not.toHaveProperty("encrypted_content")
      expect(sentBody.input[1]).not.toHaveProperty("encrypted_content")
    }
  })

  test("does not retry an unrelated 400", async () => {
    const fetchMock = mock(() =>
      Promise.resolve(new Response("invalid tool schema", { status: 400 })),
    )
    // @ts-expect-error – mock doesn't implement full fetch signature
    globalThis.fetch = fetchMock

    let caught: unknown
    try {
      await createResponses(payloadWithEncryptedReasoning())
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HTTPError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
