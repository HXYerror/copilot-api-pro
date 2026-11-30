import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import { state } from "~/lib/state"
import {
  createChatCompletions,
  type ChatCompletionsPayload,
} from "~/services/copilot/create-chat-completions"

const geminiModel = "gemini-3-pro-preview"
const openAIModel = "gpt-4o"
const defaultLimit = 8192

let previousToken: typeof state.copilotToken
let previousModels: typeof state.models

beforeEach(() => {
  previousToken = state.copilotToken
  previousModels = state.models
  state.copilotToken = "test-token"
  state.models = {
    object: "list",
    data: [geminiModel, openAIModel].map((id) => ({
      id,
      name: id,
      vendor: id === geminiModel ? "Google" : "OpenAI",
      version: "1",
      preview: false,
      model_picker_enabled: true,
      object: "model",
      capabilities: {
        family: id,
        tokenizer: "o200k_base",
        type: "chat",
        limits: { max_output_tokens: defaultLimit },
        supports: {},
      },
    })),
  }
})

afterEach(() => {
  state.copilotToken = previousToken
  state.models = previousModels
})

async function captureUpstreamBody(
  overrides: Partial<ChatCompletionsPayload>,
  model = geminiModel,
) {
  const payload: ChatCompletionsPayload = {
    model,
    messages: [{ role: "user", content: "hi" }],
    ...overrides,
  }
  const original = JSON.stringify(payload)
  const sentBodies: Array<unknown> = []
  const mockFetch = (
    _url: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
  ) => {
    const body = init?.body
    if (typeof body !== "string") throw new Error("Expected a JSON body")
    sentBodies.push(JSON.parse(body) as unknown)
    if (payload.stream) {
      return Promise.resolve(
        new Response("data: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        }),
      )
    }
    return Promise.resolve(Response.json({ model, choices: [] }))
  }
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(mockFetch, { preconnect: globalThis.fetch.preconnect }),
  )

  try {
    const response = await createChatCompletions(payload)
    if (Symbol.asyncIterator in response) {
      for await (const _chunk of response) {
        // Drain the mocked SSE response.
      }
    }
    expect(sentBodies).toHaveLength(1)
    expect(JSON.stringify(payload)).toBe(original)
    return sentBodies[0]
  } finally {
    fetchMock.mockRestore()
  }
}

const messages = [{ role: "user", content: "hi" }]

describe("Copilot Chat Completions upstream output limit", () => {
  const geminiCases: Array<[Partial<ChatCompletionsPayload>, number]> = [
    [{ max_completion_tokens: 2048 }, 2048],
    [{ max_tokens: 1024, max_completion_tokens: 2048 }, 2048],
    [{ max_tokens: 1024 }, 1024],
    [{ max_tokens: 1024, max_completion_tokens: null }, 1024],
    [{ max_tokens: null, max_completion_tokens: 2048 }, 2048],
    [{ max_tokens: null, max_completion_tokens: null }, defaultLimit],
    [{}, defaultLimit],
  ]
  test.each(geminiCases)(
    "normalises Gemini options %j to max_tokens=%i",
    async (overrides, maxTokens) => {
      expect(await captureUpstreamBody(overrides)).toEqual({
        model: geminiModel,
        messages,
        max_tokens: maxTokens,
      })
    },
  )

  test("keeps the explicit modern field for non-Gemini models", async () => {
    expect(
      await captureUpstreamBody(
        { max_tokens: 1024, max_completion_tokens: 2048 },
        openAIModel,
      ),
    ).toEqual({ model: openAIModel, messages, max_completion_tokens: 2048 })
  })

  test("does not invent a default without a model limit", async () => {
    const model = "gemini-unlisted"
    expect(await captureUpstreamBody({}, model)).toEqual({ model, messages })
  })

  test("normalises streaming requests without dropping other options", async () => {
    expect(
      await captureUpstreamBody({
        max_completion_tokens: 2048,
        stream: true,
        temperature: 0.4,
      }),
    ).toEqual({
      model: geminiModel,
      messages,
      max_tokens: 2048,
      stream: true,
      temperature: 0.4,
      stream_options: { include_usage: true },
    })
  })
})
