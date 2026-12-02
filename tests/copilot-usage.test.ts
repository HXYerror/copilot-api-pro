import { describe, expect, test } from "bun:test"

import {
  collectAnthropicUsage,
  mergeUsageSnapshot,
  readChatChunkUsage,
  readCopilotUsage,
  readResponsesEventUsage,
} from "~/lib/copilot-usage"
import { toGeminiResponse } from "~/routes/gemini/translation"

const carbonUsage = {
  usage: {
    prompt_tokens: 4818,
    completion_tokens: 128,
    total_tokens: 4946,
    prompt_tokens_details: { cached_tokens: 2765 },
    reasoning_tokens: 116,
  },
  copilot_usage: {
    total_nano_aiu: 566250000,
    token_details: [
      { token_type: "input", token_count: 2053 },
      { token_type: "cache_read", token_count: 2765 },
      { token_type: "cache_write", token_count: 0 },
      { token_type: "output", token_count: 128 },
    ],
  },
}

describe("Copilot usage accounting", () => {
  test("normalises observed Carbon response without dropping cached input", () => {
    expect(readCopilotUsage(carbonUsage)).toEqual({
      prompt_tokens: 4818,
      completion_tokens: 128,
      total_tokens: 4946,
      cache_read_tokens: 2765,
      cache_creation_tokens: 0,
      reasoning_tokens: 116,
      total_nano_aiu: 566250000,
    })
  })

  test("reconstructs totals when only billing buckets are present", () => {
    expect(
      readCopilotUsage({ copilot_usage: carbonUsage.copilot_usage }),
    ).toMatchObject({
      prompt_tokens: 4818,
      total_tokens: 4946,
    })
  })

  test("takes nested Responses usage and billed zero without confusing missing usage", () => {
    expect(
      readResponsesEventUsage({
        type: "response.incomplete",
        response: {
          usage: {
            input_tokens: 12,
            output_tokens: 4,
            input_tokens_details: { cached_tokens: 8 },
            output_tokens_details: { reasoning_tokens: 2 },
          },
        },
        copilot_usage: { total_nano_aiu: 0 },
      }),
    ).toEqual({
      prompt_tokens: 12,
      completion_tokens: 4,
      total_tokens: 16,
      cache_read_tokens: 8,
      reasoning_tokens: 2,
      total_nano_aiu: 0,
    })
    expect(
      readResponsesEventUsage({
        type: "response.created",
        response: carbonUsage,
      }),
    ).toEqual({})
    expect(
      readCopilotUsage({
        copilot_usage: { total_nano_aiu: -1, token_details: [null] },
      }),
    ).toEqual({})
  })

  test("merges cumulative Anthropic start/delta and accounts for cache writes", () => {
    const snapshot = {}
    collectAnthropicUsage(
      {
        message: {
          usage: {
            input_tokens: 10,
            output_tokens: 1,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 5,
          },
        },
      },
      snapshot,
    )
    expect(
      collectAnthropicUsage({ usage: { output_tokens: 9 } }, snapshot),
    ).toEqual({
      prompt_tokens: 35,
      completion_tokens: 9,
      total_tokens: 44,
      cache_read_tokens: 20,
      cache_creation_tokens: 5,
    })
  })

  test("ignores zero content placeholders and does not add repeated snapshots", () => {
    const usage = readChatChunkUsage({ choices: [], ...carbonUsage })
    const zero = readChatChunkUsage({
      choices: [{ delta: { content: "x" } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      copilot_usage: { total_nano_aiu: 0 },
    })
    expect(zero).toEqual({})
    expect(mergeUsageSnapshot(usage, zero)).toEqual(usage)
    expect(mergeUsageSnapshot(usage, usage)).toEqual(usage)
  })

  test("Gemini candidates exclude reasoning, while total and cached input remain intact", () => {
    const response = toGeminiResponse({
      ...carbonUsage,
      id: "sample",
      model: "gemini-4-carbon",
      object: "chat.completion",
      created: 0,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
          logprobs: null,
        },
      ],
    })
    expect(response?.usageMetadata).toEqual({
      promptTokenCount: 4818,
      candidatesTokenCount: 12,
      totalTokenCount: 4946,
      cachedContentTokenCount: 2765,
      thoughtsTokenCount: 116,
    })
  })
})
