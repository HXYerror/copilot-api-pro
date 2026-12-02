import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { getConfig, loadConfig } from "~/lib/config-store"
import { closeDb, initDb } from "~/lib/db"
import { redactGeminiQuery } from "~/lib/gemini-api"
import { state } from "~/lib/state"
import { server } from "~/server"
import { createKey } from "~/services/keys"

const alias = "carbon"
const model = "gemini-4-carbon"
const prefix = "/v1beta/models/"
const contents = [{ role: "user", parts: [{ text: "hello" }] }]
let key: string
let db: ReturnType<typeof initDb>
let previousConfigPath: string
let previousToken: typeof state.copilotToken
let previousModels: typeof state.models

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-route-test-"))
  previousConfigPath = join(dir, "previous.json")
  await writeFile(previousConfigPath, JSON.stringify(getConfig()), {
    mode: 0o600,
  })
  const file = join(dir, "config.json")
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      models: {
        [alias]: { upstream: model },
        other: { upstream: model },
        disabled: { upstream: model, enabled: false },
        default: { upstream: "gpt-4o" },
      },
      default_model_alias: "default",
      features: { auth: true, telemetry: false, debug: false },
    }),
    { mode: 0o600 },
  )
  await loadConfig(file)
  db = initDb(
    join(dir, "test.db"),
    join(import.meta.dir, "../src/lib/migrations"),
  )
  key = createKey({ tier: "client", allowedModels: [alias] }).plain
  previousToken = state.copilotToken
  previousModels = state.models
  state.copilotToken = "test-token"
  state.models = undefined
})

afterAll(async () => {
  state.copilotToken = previousToken
  state.models = previousModels
  closeDb(db)
  await loadConfig(previousConfigPath)
})

function request(operation: string, body: unknown, apiKey?: string) {
  return server.request(prefix + operation, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
    },
    body: JSON.stringify(body),
  })
}

describe("Gemini API", () => {
  test("lists only authorized, enabled Gemini aliases for native discovery", async () => {
    const url = "/v1beta/models"
    expect((await server.request(url + `?key=${key}`)).status).toBe(401)
    expect(redactGeminiQuery(`GET ${url}?key=${key} 401`)).toBe(
      `GET ${url}?[REDACTED] 401`,
    )
    for (const headers of [
      new Headers({ "x-goog-api-key": key }),
      new Headers({ authorization: `Bearer ${key}` }),
    ]) {
      const response = await server.request(url, { headers })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        models: [
          {
            name: `models/${alias}`,
            baseModelId: alias,
            displayName: alias,
            supportedGenerationMethods: [
              "generateContent",
              "streamGenerateContent",
            ],
          },
        ],
      })
    }
  })

  test("requires a proxy key and ignores query credentials", async () => {
    const operation = `${alias}:generateContent?key=${key}`
    expect((await request(operation, { contents })).status).toBe(401)
    expect(redactGeminiQuery(`POST ${prefix}${operation} 401`)).toBe(
      `POST ${prefix}${alias}:generateContent?[REDACTED] 401`,
    )
  })

  test("enforces key scope and does not fall back for explicit Gemini models", async () => {
    expect(
      (await request("other:generateContent", { contents }, key)).status,
    ).toBe(403)
    for (const name of ["unknown", "default", "disabled"]) {
      expect(
        (await request(`${name}:generateContent`, { contents }, key)).status,
      ).toBe(404)
    }
  })

  test("rejects forced tool calls without declarations and malformed media", async () => {
    const operation = `${alias}:generateContent`
    const requiredTool = {
      contents,
      toolConfig: { functionCallingConfig: { mode: "ANY" } },
    }
    const media = { contents: [{ parts: [{ inlineData: { data: "test" } }] }] }
    expect((await request(operation, requiredTool, key)).status).toBe(400)
    expect((await request(operation, media, key)).status).toBe(400)
  })
})

test.each([true, false])(
  "streams thoughts before the tool finishes only when requested (%s)",
  async (includeThoughts) => {
    const { readable, writable } = new TransformStream<Uint8Array>()
    const writer = writable.getWriter()
    const encoder = new TextEncoder()
    const send = (choice: unknown) =>
      writer.write(
        encoder.encode(
          `data: ${JSON.stringify({ model, choices: [choice] })}\n\n`,
        ),
      )
    const mock = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(readable),
    )
    try {
      const res = await request(
        `${alias}:streamGenerateContent`,
        {
          contents,
          generationConfig: { thinkingConfig: { includeThoughts } },
        },
        key,
      )
      const reader = res.body?.getReader()
      if (!reader) throw new Error("Missing Gemini response stream")
      const read = async () => {
        const result = await reader.read()
        return result.done ? "" : (
            new TextDecoder().decode(result.value as Uint8Array)
          )
      }
      expect(await read()).toBe(": keepalive\n\n")
      await send({ delta: { reasoning_text: "working" } })
      if (includeThoughts)
        expect(await read()).toContain('"text":"working","thought":true')
      await send({
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "call_1",
              function: { name: "demo", arguments: '{"arg":' },
            },
          ],
        },
      })
      await send({
        delta: { tool_calls: [{ index: 0, function: { arguments: "1}" } }] },
        finish_reason: "tool_calls",
      })
      expect(await read()).toContain(
        '"functionCall":{"id":"call_1","name":"demo","args":{"arg":1}}',
      )
      await writer.write(encoder.encode("data: [DONE]\n\n"))
      expect(await read()).toContain('"finishReason":"STOP"')
      expect((await reader.read()).done).toBe(true)
    } finally {
      void writer.abort().catch(() => {})
      mock.mockRestore()
    }
  },
)

test("flushes a heartbeat before upstream headers and preserves a later HTTP error in SSE", async () => {
  const upstream = Promise.withResolvers<Response>()
  const mock = spyOn(globalThis, "fetch").mockReturnValue(upstream.promise)
  try {
    const res = await request(
      `${alias}:streamGenerateContent`,
      { contents },
      key,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("x-accel-buffering")).toBe("no")
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform")
    expect(res.headers.has("connection")).toBe(false)
    expect(res.headers.has("transfer-encoding")).toBe(false)
    const reader = res.body?.getReader()
    if (!reader) throw new Error("Missing Gemini response stream")
    const first = await reader.read()
    if (first.done) throw new Error("Missing initial heartbeat")
    expect(new TextDecoder().decode(first.value as Uint8Array)).toBe(
      ": keepalive\n\n",
    )
    upstream.resolve(
      Response.json({ error: { message: "Quota exceeded" } }, { status: 429 }),
    )
    const error = await reader.read()
    if (error.done) throw new Error("Missing SSE error")
    expect(new TextDecoder().decode(error.value as Uint8Array)).toContain(
      '"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"',
    )
    expect((await reader.read()).done).toBe(true)
  } finally {
    mock.mockRestore()
  }
})

test("emits a deadline error when Copilot never sends headers", async () => {
  const setTimer = globalThis.setTimeout
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign(
      (callback: () => void, delay?: number) =>
        setTimer(callback, delay === 120_000 ? 10 : delay),
      { __promisify__: setTimer.__promisify__ },
    ),
  )
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (_url: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("Timed out")),
            { once: true },
          )
        }),
      { preconnect: globalThis.fetch.preconnect },
    ),
  )
  try {
    const res = await request(
      `${alias}:streamGenerateContent`,
      { contents },
      key,
    )
    expect(await res.text()).toContain(
      '"code":504,"status":"DEADLINE_EXCEEDED"',
    )
  } finally {
    mock.mockRestore()
    timer.mockRestore()
  }
})

test("preserves multi-turn text, filters client keys and sends exactly one limit", async () => {
  const calls: Array<unknown> = []
  const upstream = (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = init?.body
    if (typeof body !== "string") throw new Error("Missing body")
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBeNull()
    calls.push(JSON.parse(body) as unknown)
    const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
    const sse = [
      event({ model, choices: [{ delta: { content: "an" } }] }),
      event({
        model,
        choices: [{ delta: { content: "swer" }, finish_reason: "stop" }],
      }),
      event({
        model,
        choices: [],
        usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
      }),
      "data: [DONE]\n\n",
    ].join("")
    return Promise.resolve(
      new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    )
  }
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(upstream, { preconnect: globalThis.fetch.preconnect }),
  )
  try {
    const input = {
      contents: [
        ...contents,
        { role: "model", parts: [{ text: "previous" }] },
        ...contents,
      ],
      systemInstruction: { parts: [{ text: "system" }] },
      generationConfig: {
        maxOutputTokens: 512,
        thinkingConfig: { thinkingLevel: "MEDIUM" },
      },
      tools: [{ functionDeclarations: [{ name: "read_file" }] }],
    }
    const response = await request(
      `${alias}:streamGenerateContent?alt=sse`,
      input,
      key,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const body = await response.text()
    expect(body).toContain('"parts":[{"text":"an"}]')
    expect(body).toContain('"parts":[{"text":"swer"}]')
    expect(body).toContain('"totalTokenCount":10')
    expect(calls).toEqual([
      {
        model,
        messages: [
          { role: "system", content: "system" },
          { role: "user", content: "hello" },
          { role: "assistant", content: "previous" },
          { role: "user", content: "hello" },
        ],
        max_tokens: 512,
        stream: true,
        stream_options: { include_usage: true },
        tools: [
          {
            type: "function",
            function: {
              name: "read_file",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      },
    ])
  } finally {
    mock.mockRestore()
  }
})

test("assembles split tools, accepts AGY's model-role tool result and lifts tool images", async () => {
  const png = { inlineData: { mimeType: "image/png", data: "YWJjZA==" } }
  const calls: Array<unknown> = []
  const upstream = (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({
      body:
        typeof init?.body === "string" ?
          (JSON.parse(init.body) as unknown)
        : undefined,
      vision: new Headers(init?.headers).get("copilot-vision-request"),
    })
    if (calls.length === 1) {
      const events = [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                function: { name: "read_file", arguments: '{"path":' },
              },
            ],
          },
        },
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '"a.png"}' } }],
          },
          finish_reason: "tool_calls",
        },
      ]
      return Promise.resolve(
        new Response(
          events
            .map(
              (choice) =>
                `data: ${JSON.stringify({ model, choices: [choice] })}\n\n`,
            )
            .join("") + "data: [DONE]\n\n",
        ),
      )
    }
    return Promise.resolve(
      Response.json({
        model,
        choices: [{ finish_reason: "stop", message: { content: "blue" } }],
      }),
    )
  }
  const mock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(upstream, { preconnect: globalThis.fetch.preconnect }),
  )
  try {
    const tools = [
      {
        functionDeclarations: [
          {
            name: "read_file",
            parameters: {
              type: "OBJECT",
              properties: { path: { type: "STRING" } },
              propertyOrdering: ["path"],
            },
          },
        ],
      },
    ]
    const first = await request(
      `${alias}:streamGenerateContent`,
      { contents, tools },
      key,
    )
    const part = {
      functionCall: {
        id: "call_1",
        name: "read_file",
        args: { path: "a.png" },
      },
    }
    expect(await first.text()).toContain(JSON.stringify(part))
    const result = await request(
      `${alias}:generateContent`,
      {
        tools,
        contents: [
          ...contents,
          { role: "model", parts: [part] },
          {
            role: "model",
            parts: [
              {
                functionResponse: {
                  id: "call_1",
                  name: "read_file",
                  response: { output: "image" },
                  parts: [png],
                },
              },
            ],
          },
        ],
      },
      key,
    )
    expect(result.status).toBe(200)
    expect(calls[0]).toMatchObject({
      body: {
        tools: [
          {
            function: {
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
              },
            },
          },
        ],
      },
    })
    expect(calls[1]).toMatchObject({
      vision: "true",
      body: {
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", tool_calls: [{ id: "call_1" }] },
          {
            role: "tool",
            tool_call_id: "call_1",
            content: '{"output":"image"}',
          },
          {
            role: "user",
            content: [
              { type: "text" },
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,YWJjZA==" },
              },
            ],
          },
        ],
      },
    })
  } finally {
    mock.mockRestore()
  }
})
