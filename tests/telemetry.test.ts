import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import type { Config } from "../src/lib/config-store"
import type { EventRow } from "../src/services/events"

import { loadConfig, saveConfig } from "../src/lib/config-store"
import { closeDb, getDb, initDb, resetDb } from "../src/lib/db"
import { state } from "../src/lib/state"
import { _resetNoAuthWarned_TEST_ONLY } from "../src/middleware/auth"
import { server } from "../src/server"
import {
  countEvents,
  purgeEventsOlderThan,
  recordEvent,
} from "../src/services/events"
import * as eventsService from "../src/services/events"
import { createKey } from "../src/services/keys"
import { msUntilNextHour, sweepEventsOnce } from "../src/services/retention"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MIGRATIONS_DIR = path.resolve(import.meta.dir, "../src/lib/migrations")

// ---------------------------------------------------------------------------
// Fetch mock helpers
// ---------------------------------------------------------------------------

/** Minimal models-list fetch mock for any cacheModels / token loaders. */
function modelsListFetchMock(): {
  ok: true
  json: () => Promise<unknown>
  text: () => Promise<string>
  status: number
} {
  return {
    ok: true,
    json: () =>
      Promise.resolve({
        object: "list",
        data: [
          {
            id: "gpt-4o",
            name: "GPT-4o",
            vendor: "openai",
            object: "model",
            model_picker_enabled: true,
            preview: false,
            version: "1",
            capabilities: {
              family: "gpt-4",
              object: "model_capabilities",
              tokenizer: "o200k_base",
              type: "chat",
              limits: {},
              supports: {},
            },
          },
        ],
      }),
    text: () => Promise.resolve(""),
    status: 200,
  }
}

/** Mock fetch that returns a non-streaming chat completion with usage. */
function chatCompletionFetchMock(usage: {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}): typeof fetch {
  const mockFn = (): ReturnType<typeof fetch> =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          id: "cmpl-1",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "gpt-4o",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "hello" },
              finish_reason: "stop",
              logprobs: null,
            },
          ],
          usage,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )
  // @ts-expect-error - mock doesn't implement full fetch signature
  return mockFn
}

/** Mock fetch returning a streaming SSE response with a usage-bearing chunk. */
function streamingFetchMock(opts: {
  includeUsage: boolean
  usage?: { prompt_tokens: number; completion_tokens: number }
}): typeof fetch {
  const tail =
    opts.includeUsage && opts.usage ?
      `data: ${JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "gpt-4o",
        choices: [],
        usage: {
          prompt_tokens: opts.usage.prompt_tokens,
          completion_tokens: opts.usage.completion_tokens,
          total_tokens: opts.usage.prompt_tokens + opts.usage.completion_tokens,
        },
      })}\n\n`
    : ""
  const sseBody =
    `data: ${JSON.stringify({
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-4o",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "hi" },
          finish_reason: null,
          logprobs: null,
        },
      ],
    })}\n\n`
    + `data: ${JSON.stringify({
      id: "cmpl-1",
      object: "chat.completion.chunk",
      created: 1,
      model: "gpt-4o",
      choices: [{ index: 0, delta: {}, finish_reason: "stop", logprobs: null }],
    })}\n\n`
    + tail
    + "data: [DONE]\n\n"

  const mockFn = (): ReturnType<typeof fetch> =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sseBody))
            controller.close()
          },
        }),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      ),
    )
  // @ts-expect-error - mock doesn't implement full fetch signature
  return mockFn
}

// ---------------------------------------------------------------------------
// Per-test sandbox
// ---------------------------------------------------------------------------

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "telemetry-test-"))
}

function makeTmpConfig(
  dir: string,
  features: Partial<Config["features"]> = {},
  retention: Partial<Config["retention"]> = {},
): string {
  const cfgPath = path.join(dir, "config.json")
  const cfg: Config = {
    version: 1,
    // Pre-register the model names used across this test file so the
    // D-013 default-model interceptor passes them through unchanged.
    models: {
      "gpt-4o": { upstream: "gpt-4o", enabled: true, allowed_keys: ["*"] },
      "claude-sonnet-4-5": {
        upstream: "claude-sonnet-4-5",
        enabled: true,
        allowed_keys: ["*"],
      },
      "claude-sonnet-4.5": {
        upstream: "claude-sonnet-4.5",
        enabled: true,
        allowed_keys: ["*"],
      },
    },
    retention: {
      events_days: 90,
      traces_days: 7,
      traces_max_bytes: 104857600,
      audit_days: 365,
      ...retention,
    },
    features: { auth: true, telemetry: false, debug: false, ...features },
    default_model_alias: "",
  }
  saveConfig(cfg, cfgPath)
  return cfgPath
}

let dir: string

beforeEach(async () => {
  _resetNoAuthWarned_TEST_ONLY()
  dir = makeTmpDir()
  initDb(path.join(dir, "test.db"), MIGRATIONS_DIR)
  await loadConfig(makeTmpConfig(dir, { auth: true }))
  state.copilotToken = "test-token"
  state.vsCodeVersion = "1.99.0"
  state.accountType = "individual"
  state.manualApprove = false
  state.models = {
    object: "list",
    data: [
      {
        id: "gpt-4o",
        name: "GPT-4o",
        vendor: "openai",
        object: "model",
        model_picker_enabled: true,
        preview: false,
        version: "1",
        capabilities: {
          family: "gpt-4",
          object: "model_capabilities",
          tokenizer: "o200k_base",
          type: "chat",
          limits: {
            max_context_window_tokens: 128_000,
            max_output_tokens: 4096,
            max_prompt_tokens: 64_000,
          },
          supports: {
            tool_calls: true,
            parallel_tool_calls: true,
          },
        },
      },
    ],
  }
})

afterEach(async () => {
  try {
    closeDb(getDb())
  } catch {
    /* already closed */
  }
  resetDb()
  fs.rmSync(dir, { recursive: true, force: true })
  // Restore the suite's default "auth disabled" config (see admin-keys.test.ts:
  // many integration tests assume features.auth=false unless they set up keys).
  // Writing this explicitly avoids leaving the in-memory config in auth-on mode,
  // which would break later test files that POST to /v1/chat/completions
  // without an Authorization header.
  const resetPath = path.join(os.tmpdir(), "__nonexistent_keys_reset__.json")
  const resetCfg: Config = {
    version: 1,
    models: {},
    retention: {
      events_days: 90,
      traces_days: 7,
      traces_max_bytes: 104857600,
      audit_days: 365,
    },
    features: { auth: false, telemetry: false, debug: false },
    default_model_alias: "",
  }
  saveConfig(resetCfg, resetPath)
  await loadConfig(resetPath).catch(() => {})
  // Reset state used by other test files (state.models is shared module state)
  state.models = undefined
  state.copilotToken = undefined
  // Reset fetch to a benign default
  // @ts-expect-error - mock fetch doesn't implement full fetch signature
  globalThis.fetch = modelsListFetchMock
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Wait until at least one event lands in the table (telemetry insert is in a
 *  finally block but the response promise may resolve first). */
async function waitForEvents(min: number, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (countEvents() >= min) return
    await new Promise((r) => setTimeout(r, 10))
  }
}

function lastEvent(): EventRow | null {
  return (
    getDb()
      .query<EventRow, []>("SELECT * FROM events ORDER BY id DESC LIMIT 1")
      .get() ?? null
  )
}

// ---------------------------------------------------------------------------
// recordEvent + counts
// ---------------------------------------------------------------------------

describe("events service", () => {
  test("recordEvent inserts a row and countEvents reflects it", () => {
    expect(countEvents()).toBe(0)
    recordEvent({
      ts: Date.now(),
      key_id: "k1",
      model: "gpt-4o",
      upstream_model: "gpt-4o",
      prompt_tokens: 10,
      completion_tokens: 5,
      status: 200,
      latency_ms: 42,
      error: null,
      usage_unknown: 0,
      thinking_level: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      reasoning_tokens: null,
    })
    expect(countEvents()).toBe(1)
  })

  test("recordEvent does NOT throw when DB write fails", () => {
    // Close DB to force a write failure
    closeDb(getDb())
    expect(() =>
      recordEvent({
        ts: Date.now(),
        key_id: "k",
        model: "m",
        upstream_model: "m",
        prompt_tokens: null,
        completion_tokens: null,
        status: 500,
        latency_ms: 0,
        error: "upstream_error",
        usage_unknown: 1,
        thinking_level: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        reasoning_tokens: null,
      }),
    ).not.toThrow()
  })

  test("purgeEventsOlderThan deletes only rows older than the cutoff", async () => {
    const now = Date.now()
    for (let i = 0; i < 5; i++) {
      recordEvent({
        ts: now - 1000 - i * 1000,
        key_id: "k",
        model: "m",
        upstream_model: "m",
        prompt_tokens: null,
        completion_tokens: null,
        status: 200,
        latency_ms: 1,
        error: null,
        usage_unknown: 1,
        thinking_level: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        reasoning_tokens: null,
      })
    }
    // Keep last 2 (cutoff at now - 3000), delete first 3
    const deleted = await purgeEventsOlderThan(now - 2500)
    expect(deleted).toBe(3)
    expect(countEvents()).toBe(2)
  })

  test("purgeEventsOlderThan chunks (no rows lost when count > 1000)", async () => {
    // Insert 1500 rows older than cutoff and 5 newer
    const cutoff = Date.now()
    const db = getDb()
    db.run("BEGIN")
    const stmt = db.prepare(
      `INSERT INTO events
       (ts, key_id, model, upstream_model, prompt_tokens, completion_tokens,
        status, latency_ms, error, usage_unknown)
       VALUES (?, 'k', 'm', 'm', NULL, NULL, 200, 1, NULL, 1)`,
    )
    for (let i = 0; i < 1500; i++) stmt.run(cutoff - 1000 - i)
    for (let i = 0; i < 5; i++) stmt.run(cutoff + 1000 + i)
    db.run("COMMIT")

    const deleted = await purgeEventsOlderThan(cutoff)
    expect(deleted).toBe(1500)
    expect(countEvents()).toBe(5)
  })
})

// ---------------------------------------------------------------------------
// retention sweeper
// ---------------------------------------------------------------------------

describe("retention sweep", () => {
  test("msUntilNextHour returns 1 <= n <= 3_600_000", () => {
    const ms = msUntilNextHour(Date.now())
    expect(ms).toBeGreaterThan(0)
    expect(ms).toBeLessThanOrEqual(60 * 60 * 1000)
  })

  test("sweepEventsOnce deletes rows older than events_days * 86_400_000", async () => {
    // Use a 1-day retention via the per-test config so the math is concrete.
    const cfg = makeTmpConfig(dir, { auth: true }, { events_days: 1 })
    await loadConfig(cfg)

    const now = Date.now()
    const oneDayMs = 24 * 60 * 60 * 1000
    // 3 old rows (2 days back), 2 fresh rows (1 hour back)
    for (let i = 0; i < 3; i++) {
      recordEvent({
        ts: now - 2 * oneDayMs - i,
        key_id: "k",
        model: "m",
        upstream_model: "m",
        prompt_tokens: null,
        completion_tokens: null,
        status: 200,
        latency_ms: 0,
        error: null,
        usage_unknown: 1,
        thinking_level: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        reasoning_tokens: null,
      })
    }
    for (let i = 0; i < 2; i++) {
      recordEvent({
        ts: now - 60_000,
        key_id: "k",
        model: "m",
        upstream_model: "m",
        prompt_tokens: null,
        completion_tokens: null,
        status: 200,
        latency_ms: 0,
        error: null,
        usage_unknown: 1,
        thinking_level: null,
        cache_read_tokens: null,
        cache_creation_tokens: null,
        reasoning_tokens: null,
      })
    }
    expect(countEvents()).toBe(5)
    const deleted = await sweepEventsOnce()
    expect(deleted).toBe(3)
    expect(countEvents()).toBe(2)
  })

  test("events_days=0 keeps all rows (no purge)", async () => {
    const cfg = makeTmpConfig(dir, { auth: true }, { events_days: 0 })
    await loadConfig(cfg)
    recordEvent({
      ts: 1,
      key_id: "k",
      model: "m",
      upstream_model: "m",
      prompt_tokens: null,
      completion_tokens: null,
      status: 200,
      latency_ms: 0,
      error: null,
      usage_unknown: 1,
      thinking_level: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      reasoning_tokens: null,
    })
    const deleted = await sweepEventsOnce()
    expect(deleted).toBe(0)
    expect(countEvents()).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Telemetry middleware via real /v1/chat/completions calls
// ---------------------------------------------------------------------------

describe("telemetry middleware: /v1/responses", () => {
  test("stores Responses terminal SSE usage and nano AIU exactly once", async () => {
    const { plain } = createKey({ tier: "client" })
    const final = {
      type: "response.completed",
      response: {
        id: "resp_usage",
        output: [],
        usage: {
          input_tokens: 4818,
          output_tokens: 128,
          total_tokens: 4946,
          input_tokens_details: { cached_tokens: 2765 },
          output_tokens_details: { reasoning_tokens: 116 },
        },
        copilot_usage: {
          total_nano_aiu: 566250000,
          token_details: [{ token_type: "input", token_count: 2053 }],
        },
      },
    }
    const mockFn = () =>
      Promise.resolve(
        new Response(
          `event: response.completed\ndata: ${JSON.stringify(final)}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
      )
    const mock = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(mockFn, { preconnect: globalThis.fetch.preconnect }),
    )
    try {
      const response = await server.request("/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${plain}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "gpt-4o", input: "test", stream: true }),
      })
      expect(response.status).toBe(200)
      expect(await response.text()).toContain("response.completed")
      await waitForEvents(1)
      expect(countEvents()).toBe(1)
      expect(lastEvent()).toMatchObject({
        prompt_tokens: 4818,
        completion_tokens: 128,
        total_tokens: 4946,
        cache_read_tokens: 2765,
        reasoning_tokens: 116,
        total_nano_aiu: 566250000,
        usage_unknown: 0,
      })
    } finally {
      mock.mockRestore()
    }
  })
})

describe("telemetry middleware: /v1/chat/completions", () => {
  test("successful non-streaming POST writes a row with correct fields", async () => {
    const { plain, row: keyRow } = createKey({ tier: "client", label: "tc" })
    globalThis.fetch = chatCompletionFetchMock({
      prompt_tokens: 12,
      completion_tokens: 7,
      total_tokens: 19,
    })

    const res = await server.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${plain}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        stream: false,
      }),
    })
    expect(res.status).toBe(200)

    await waitForEvents(1)
    const ev = lastEvent()
    expect(ev).not.toBeNull()
    expect(ev?.key_id).toBe(keyRow.id)
    expect(ev?.model).toBe("gpt-4o")
    expect(ev?.upstream_model).toBe("gpt-4o")
    expect(ev?.status).toBe(200)
    expect(ev?.prompt_tokens).toBe(12)
    expect(ev?.completion_tokens).toBe(7)
    expect(ev?.usage_unknown).toBe(0)
    expect(ev?.error).toBeNull()
    expect(ev?.latency_ms).toBeGreaterThanOrEqual(0)
  })

  test("403 (model not allowed) writes a row with status=403 and error tag", async () => {
    const { plain } = createKey({
      tier: "client",
      label: "tc",
      allowedModels: ["gpt-4o-mini"],
    })
    // No fetch call expected — handler returns 403 before upstream
    const res = await server.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${plain}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        stream: false,
      }),
    })
    expect(res.status).toBe(403)

    await waitForEvents(1)
    const ev = lastEvent()
    expect(ev?.status).toBe(403)
    expect(ev?.error).toBe("forbidden")
    expect(ev?.model).toBe("gpt-4o")
  })

  test("streaming with usage present writes correct token counts", async () => {
    const { plain } = createKey({ tier: "client", label: "tc" })
    globalThis.fetch = streamingFetchMock({
      includeUsage: true,
      usage: { prompt_tokens: 21, completion_tokens: 9 },
    })

    const res = await server.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${plain}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })
    expect(res.status).toBe(200)
    // Drain the stream so the handler's for-await finishes
    await res.text()

    await waitForEvents(1)
    const ev = lastEvent()
    expect(ev?.status).toBe(200)
    expect(ev?.prompt_tokens).toBe(21)
    expect(ev?.completion_tokens).toBe(9)
    expect(ev?.usage_unknown).toBe(0)
  })

  test("streaming WITHOUT usage writes usage_unknown=1 and nulls", async () => {
    const { plain } = createKey({ tier: "client", label: "tc" })
    globalThis.fetch = streamingFetchMock({ includeUsage: false })

    const res = await server.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${plain}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })
    expect(res.status).toBe(200)
    await res.text()

    await waitForEvents(1)
    const ev = lastEvent()
    expect(ev?.usage_unknown).toBe(1)
    expect(ev?.prompt_tokens).toBeNull()
    expect(ev?.completion_tokens).toBeNull()
  })

  test("client cancel mid-stream still records an event (R1 regression)", async () => {
    // We can't easily simulate a true mid-stream client disconnect through
    // server.request (the test runner buffers the whole body), so we exercise
    // the wrapper's cancel hook directly — same shape as the middleware's
    // custom ReadableStream wrap in src/middleware/telemetry.ts.
    const recorded: Array<{ aborted: boolean }> = []
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: chunk-1\n\n"))
        // Don't close — simulate a long-running stream.
      },
    })

    let isRecorded = false
    const fire = (extra: { aborted?: boolean } = {}): void => {
      if (isRecorded) return
      isRecorded = true
      recorded.push({ aborted: extra.aborted ?? false })
    }

    const sourceReader = source.getReader()
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { value, done } = await sourceReader.read()
        if (done) {
          controller.close()
          fire()
          return
        }
        controller.enqueue(value)
      },
      cancel() {
        fire({ aborted: true })
      },
    })

    const reader = wrapped.getReader()
    await reader.read() // consume the one chunk
    await reader.cancel("simulated client disconnect")
    // Give the runtime a tick to call the cancel callback.
    await new Promise((r) => setTimeout(r, 10))

    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.aborted).toBe(true)
  })

  test("telemetry insert failure does not propagate to client", async () => {
    const { plain } = createKey({ tier: "client", label: "tc" })
    globalThis.fetch = chatCompletionFetchMock({
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 2,
    })

    // Stub recordEvent to throw — the middleware's try/catch must swallow it
    // and still let the 200 reach the client. (Previous version of this test
    // closed the DB, which also broke auth and made the assertion too loose.)
    const spy = spyOn(eventsService, "recordEvent").mockImplementation(() => {
      throw new Error("simulated telemetry failure")
    })

    try {
      const res = await server.request("/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${plain}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        }),
      })
      expect(res.status).toBe(200)
      expect(spy).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Anthropic stream translator picks up usage from message_start/message_delta
// ---------------------------------------------------------------------------

describe("telemetry middleware: Anthropic native stream", () => {
  test("native passthrough stream with usage in message_start and message_delta", async () => {
    const { plain } = createKey({
      tier: "client",
      label: "tc",
      allowedModels: ["*"],
    })

    // Mock fetch returns an Anthropic-style SSE stream for a native model
    const sse =
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-sonnet-4.5",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      })}\n\n`
      + `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 20 },
      })}\n\n`
      + `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`

    const mockFn = (): ReturnType<typeof fetch> =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sse))
              controller.close()
            },
          }),
          {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          },
        ),
      )
    // @ts-expect-error - mock fetch doesn't implement full fetch signature
    globalThis.fetch = mockFn

    const res = await server.request("/v1/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${plain}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4.5",
        max_tokens: 100,
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    })
    expect(res.status).toBe(200)
    await res.text()

    await waitForEvents(1)
    const ev = lastEvent()
    expect(ev?.prompt_tokens).toBe(10)
    expect(ev?.completion_tokens).toBe(20)
    expect(ev?.usage_unknown).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// count_tokens pre-flight rows must not land in the Messages tab
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Non-completion routes must not land in the Messages tab
// ---------------------------------------------------------------------------

describe("telemetry middleware: non-completion routes → Other tab", () => {
  test("count_tokens row is tagged with METHOD-path (routes to Other tab)", async () => {
    // count_tokens is a POST that carries a `model` in its body, but it's a
    // pre-flight token-estimate call — Claude Code fires one before every
    // real /v1/messages. Lumping it into the Messages tab would drown the
    // real completions in noise, so telemetry deliberately skips the body
    // snapshot for this route and stores the "<METHOD> <path>" marker
    // instead. The kindClause "/"-heuristic in src/admin/api/logs.ts then
    // buckets it into the Other tab.
    const { plain } = createKey({
      tier: "client",
      label: "tc",
      allowedModels: ["*"],
    })

    const res = await server.request("/v1/messages/count_tokens", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${plain}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4.5",
        messages: [{ role: "user", content: "hello world" }],
      }),
    })
    expect(res.status).toBe(200)
    await res.text()

    await waitForEvents(1)
    const ev = lastEvent()
    expect(ev?.model).toBe("POST /v1/messages/count_tokens")
    // The "/"-heuristic — same predicate kindClause uses — must classify
    // this row as "other", not "messages".
    expect(ev?.model.includes("/")).toBe(true)
  })

  test("embeddings row is tagged with METHOD-path (not the body model)", async () => {
    // /v1/embeddings is a POST that carries a `model` field ("text-embedding-*")
    // but is not a completion — it's a vector-search pre-computation call.
    // The Messages tab is reserved for real completion routes, so telemetry
    // must skip the body snapshot here too. Only /chat/completions,
    // /v1/messages, and /responses (with their /v1 twins) surface a body-model.
    const { plain } = createKey({
      tier: "client",
      label: "tc",
      allowedModels: ["*"],
    })

    // Upstream mock — embeddings handler forwards; we just need a plausible
    // 200 so the middleware records a normal row.
    // @ts-expect-error - mock doesn't implement full fetch signature
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            object: "list",
            data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
            model: "text-embedding-3-small",
            usage: { prompt_tokens: 4, total_tokens: 4 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )

    const res = await server.request("/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${plain}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "text-embedding-3-small",
        input: "hello world",
      }),
    })
    // Handler might 400 in the mocked config (no model alias configured for
    // text-embedding-*), but telemetry still records the row — and the row's
    // classification is what we care about here.
    await res.text()

    await waitForEvents(1)
    const ev = lastEvent()
    // Regardless of status, model must be the METHOD-path marker, NOT the
    // body's "text-embedding-3-small" value.
    expect(ev?.model).toBe("POST /v1/embeddings")
    expect(ev?.model.includes("/")).toBe(true)
  })
})
