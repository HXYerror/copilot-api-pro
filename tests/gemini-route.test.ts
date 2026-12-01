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
  state.copilotToken = "test-token"
})

afterAll(async () => {
  state.copilotToken = previousToken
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

describe("Gemini text API", () => {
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

  test("rejects tool execution and non-text content", async () => {
    const operation = `${alias}:generateContent`
    const requiredTool = {
      contents,
      toolConfig: { functionCallingConfig: { mode: "ANY" } },
    }
    const media = { contents: [{ parts: [{ inlineData: { data: "test" } }] }] }
    expect((await request(operation, requiredTool, key)).status).toBe(400)
    expect((await request(operation, media, key)).status).toBe(400)
  })

  test("preserves multi-turn text, filters client keys and sends exactly one limit", async () => {
    const calls: Array<unknown> = []
    const upstream = (
      _url: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      const body = init?.body
      if (typeof body !== "string") throw new Error("Missing body")
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBeNull()
      calls.push(JSON.parse(body) as unknown)
      return Promise.resolve(
        Response.json({
          model,
          choices: [{ finish_reason: "stop", message: { content: "answer" } }],
          usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
        }),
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
        tools: [{ functionDeclarations: [{ name: "unforwarded" }] }],
      }
      const response = await request(
        `${alias}:streamGenerateContent?alt=sse`,
        input,
        key,
      )
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream",
      )
      expect(await response.text()).toContain('"parts":[{"text":"answer"}]')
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
        },
      ])
    } finally {
      mock.mockRestore()
    }
  })
})
