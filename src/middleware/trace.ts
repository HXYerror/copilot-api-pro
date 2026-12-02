/**
 * Trace middleware (issue #36, F4.A).
 *
 * Captures the full client→proxy request and proxy→client response for the
 * subset of requests that opted in to debug capture. Activates when ANY of:
 *
 *  - `c.var.key.debug_enabled === 1` and the key is not revoked and
 *    `debug_expires_at > now` (canonical check: services/keys.isDebugActive),
 *  - the request carries `X-Capi-Debug: 1` and the caller's tier is "admin"
 *    (auth.ts strips the header for non-admin keys, so the cheap tier check
 *    here is defence-in-depth),
 *  - `config.features.debug === true` (operator-flipped global switch in the
 *    Settings UI — captures every request regardless of key state, intended
 *    for short-lived debugging sessions).
 *
 * Sits after authMiddleware and telemetryMiddleware, before route handlers,
 * mounted on the same proxied routes as telemetry (excludes /admin/* and
 * health probes).
 *
 * Body capture is capped at MAX_BODY_BYTES per leg; anything beyond is
 * replaced with "[TRUNCATED]".
 *
 * Capture-level ladder (what actually lands in the JSONL line):
 *   - "full"    — bodies on every leg. Selected when the operator opted in
 *                 up-front (per-key debug, admin X-Capi-Debug, or global
 *                 features.debug).
 *   - "full" (auto-promoted) — same shape as above, but selected because
 *                 the request ended in an error (status >= 400 or the
 *                 middleware threw). Every request buffers its bodies in
 *                 memory regardless of level, so operators can diagnose
 *                 5xx incidents without having had debug enabled beforehand.
 *   - "headers" — bodies dropped. Selected for successful (status < 400)
 *                 requests when debug wasn't opted-in. Every request still
 *                 lands in the trace file at this minimum so operators
 *                 have routing / auth / rate-limit visibility for free.
 *
 * Coverage: client→proxy and proxy→client are captured by the middleware
 * directly. The upstream legs (proxy→GitHub Copilot) are captured by helpers
 * in src/services/copilot/* via the `c.var.trace_capture_upstream` callback
 * we expose here — see the "Note on upstream capture" near the bottom of
 * this file for the contract.
 */

import type { Context, MiddlewareHandler } from "hono"

import consola from "consola"
import { randomUUID } from "node:crypto"

import { getConfig } from "~/lib/config-store"
import { redactGeminiQuery } from "~/lib/gemini-api"
import { isDebugActive } from "~/services/keys"
import { writeTrace, type TraceLeg } from "~/services/trace-writer"

import type { KeyVar } from "./auth"
import type { TelemetryVar } from "./telemetry"

const MAX_BODY_BYTES = 256 * 1024 // 256 KB per leg

// ---------------------------------------------------------------------------
// Upstream-capture API
//
// Copilot service helpers (src/services/copilot/*) can call
// `c.var.trace_capture_upstream({req, res})` to record the proxy → GitHub
// Copilot leg of the request.  The trace middleware reads this back in its
// finally hook and emits it as upstream_req / upstream_res in the JSONL line.
//
// When debug capture is NOT active, the setter is a no-op stub — helpers
// can call it unconditionally without any branching at call sites.
// ---------------------------------------------------------------------------

export interface UpstreamCapture {
  req: TraceLeg
  res?: TraceLeg
  /**
   * Streaming callers can return a Promise that resolves to the response
   * leg once the upstream stream has drained. The trace middleware awaits
   * this (with a 30s safety timeout) before writing the JSONL line so the
   * `upstream_res.body` field is populated for streaming responses.
   */
  res_pending?: Promise<TraceLeg | undefined>
}

export type TraceCaptureUpstream = (capture: UpstreamCapture) => void

export type TraceVar = KeyVar & {
  trace_capture_upstream?: TraceCaptureUpstream
  /**
   * Free-form metadata bag the route handler stashes onto the context for the
   * trace writer.  Today carries:
   *   { client_requested_model, effective_model, rewritten }
   * when the default-model fallback kicks in.  See lib/default-model.ts.
   */
  trace_meta?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Activation check
// ---------------------------------------------------------------------------

type CaptureLevel = "headers" | "full"

/**
 * Every request that clears auth is captured — at minimum in headers-only
 * mode. That gives operators routing / rate-limit / auth-decision
 * visibility for free, without any opt-in. Full-body capture is gated on
 * explicit debug signals so bodies (which are the privacy-heavy and
 * disk-heavy part) only land on disk when someone asked for them.
 */
function captureLevel(c: Context<{ Variables: KeyVar }>): CaptureLevel | null {
  const key = c.get("key") as KeyVar["key"] | undefined
  if (!key) return null

  // Global override — captures every request in full mode regardless of
  // key state. Operator-flipped via Settings UI; intended for short-lived
  // debug sessions because trace files can grow fast.
  if (getConfig().features.debug) return "full"

  // Key-level debug opt-in (the canonical "trace this key" signal).
  if (isDebugActive(key)) return "full"

  // Admin-tier override via X-Capi-Debug. authMiddleware has already
  // stripped the header (so it never leaks upstream) and surfaced the bit
  // on the context — we read from there. Tier check is redundant given
  // auth.ts only sets the flag for admin-tier callers, but keeping it
  // makes the contract explicit and survives future refactors.
  const viaHeader = c.get("debug_via_header")
  if (viaHeader === true && key.tier === "admin") return "full"

  // Default: headers-only. Small, low-privacy, always available.
  return "headers"
}

// ---------------------------------------------------------------------------
// Body capture
//
// Reads up to MAX_BODY_BYTES from a cloned Request body / wrapped Response.
// Returns a string (not bytes) since the writer JSON-stringifies the body
// before redaction anyway.
// ---------------------------------------------------------------------------

async function readBodyCapped(
  body: ReadableStream<Uint8Array> | null,
): Promise<string> {
  if (!body) return ""
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let totalBytes = 0
  let truncated = false
  try {
    while (totalBytes < MAX_BODY_BYTES) {
      const result = (await reader.read()) as {
        value?: Uint8Array
        done: boolean
      }
      if (result.done) break
      const value = result.value
      if (!value) break
      const remaining = MAX_BODY_BYTES - totalBytes
      if (value.byteLength > remaining) {
        buf += decoder.decode(value.slice(0, remaining), { stream: true })
        totalBytes = MAX_BODY_BYTES
        truncated = true
        break
      }
      buf += decoder.decode(value, { stream: true })
      totalBytes += value.byteLength
    }
    // IMPORTANT: drain the rest silently rather than cancel(). The body
    // here is a CLONED request body (req.clone().body) and Bun's tee
    // implementation back-pressures the source when one side stops
    // consuming — calling cancel() can propagate cancellation to the
    // source, which makes the handler's c.req.json() hang. Same bug
    // class as the snapshotPostMeta hang. Drain to EOF instead; we
    // discard the bytes but release the tee.
    if (totalBytes >= MAX_BODY_BYTES) {
      truncated = true
      while (true) {
        const r = (await reader.read()) as { done: boolean }
        if (r.done) break
      }
    }
  } catch (err) {
    consola.debug(`[trace] body read failed: ${String(err)}`)
  }
  return truncated ? `${buf}[TRUNCATED]` : buf
}

function headersToObj(h: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of h.entries()) out[k.toLowerCase()] = v
  return out
}

// ---------------------------------------------------------------------------
// Request capture
// ---------------------------------------------------------------------------

async function captureRequest(
  c: Context<{ Variables: KeyVar }>,
): Promise<TraceLeg> {
  const raw = c.req.raw
  // Always buffer the request body when there is one. In headers-only mode
  // we may still emit it — if the response ends up being an error (status
  // >= 400 or the middleware threw), the trace middleware auto-promotes to
  // "full" and needs the buffered body to write. Bodies that don't end up
  // getting emitted are dropped on the floor when finishTrace runs.
  let body: string | undefined
  if (raw.body && raw.method !== "GET" && raw.method !== "HEAD") {
    try {
      const cloned = raw.clone() as Request
      body = await readBodyCapped(cloned.body)
    } catch (err) {
      consola.debug(`[trace] request clone failed: ${String(err)}`)
    }
  }
  return {
    method: raw.method,
    url: redactGeminiQuery(raw.url),
    headers: headersToObj(raw.headers),
    body,
  }
}

// ---------------------------------------------------------------------------
// Response capture
//
// Wraps the response body in a passthrough ReadableStream so we can
// concurrently feed the client AND capture (capped) bytes for the trace.
// Same general shape as telemetry.ts but we also accumulate the body text.
// ---------------------------------------------------------------------------

interface ResponseCaptureState {
  buf: string
  totalBytes: number
  truncated: boolean
}

function appendCapped(
  state: ResponseCaptureState,
  decoder: TextDecoder,
  chunk: Uint8Array,
): void {
  if (state.totalBytes >= MAX_BODY_BYTES) {
    state.truncated = true
    return
  }
  const remaining = MAX_BODY_BYTES - state.totalBytes
  if (chunk.byteLength > remaining) {
    state.buf += decoder.decode(chunk.slice(0, remaining), { stream: true })
    state.totalBytes = MAX_BODY_BYTES
    state.truncated = true
    return
  }
  state.buf += decoder.decode(chunk, { stream: true })
  state.totalBytes += chunk.byteLength
}

function wrapResponseForCapture(
  c: Context<{ Variables: KeyVar }>,
  onFinish: (state: ResponseCaptureState) => void,
): void {
  const body = c.res.body
  const state: ResponseCaptureState = {
    buf: "",
    totalBytes: 0,
    truncated: false,
  }
  if (!body) {
    onFinish(state)
    return
  }

  const decoder = new TextDecoder()
  let finished = false
  const fire = (): void => {
    if (finished) return
    finished = true
    onFinish(state)
  }

  try {
    const sourceReader = body.getReader()
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const result = (await sourceReader.read()) as {
            value?: Uint8Array
            done: boolean
          }
          if (result.done) {
            controller.close()
            fire()
            return
          }
          if (result.value) {
            // Always accumulate — the middleware decides at emit time
            // whether to include the body in the JSONL line based on
            // effectiveLevel (headers vs error auto-promote vs full).
            appendCapped(state, decoder, result.value)
            controller.enqueue(result.value)
          }
        } catch (err) {
          fire()
          controller.error(err)
        }
      },
      cancel() {
        sourceReader.cancel().catch(() => {
          /* upstream already gone */
        })
        fire()
      },
    })
    c.res = new Response(wrapped, {
      status: c.res.status,
      headers: c.res.headers,
    })
  } catch (err) {
    consola.debug(`[trace] response wrap failed: ${String(err)}`)
    fire()
  }
}

function bodyOrTruncated(state: ResponseCaptureState): string {
  return state.truncated ? `${state.buf}[TRUNCATED]` : state.buf
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

export const traceMiddleware: MiddlewareHandler<{ Variables: KeyVar }> = async (
  c,
  next,
) => {
  const level = captureLevel(c)
  if (!level) {
    await next()
    return
  }

  const start = Date.now()
  const traceId = randomUUID()
  const reqLeg = await captureRequest(c)
  const key = c.get("key") as KeyVar["key"] | undefined

  // Install the upstream-capture sink. Helpers under
  // src/services/copilot/* call this with their fetch req+res shape so we
  // can record the proxy→Copilot leg of the request.
  // v1 supports a SINGLE upstream pair (most routes make exactly one
  // upstream call); subsequent captures within the same request overwrite.
  //
  // For STREAMING upstreams the capture happens asynchronously as the
  // upstream stream drains in the background — at the time `onUpstream`
  // returns, the body hasn't been accumulated yet. Callers signal this by
  // setting `cap.res_pending` to a Promise that resolves when the body is
  // ready. finishTrace awaits this promise (with a 30s safety timeout)
  // before writing the JSONL line so the upstream_res field is populated.
  //
  // Bodies are always buffered here; the decision to emit them is deferred
  // to finishTrace so error auto-promote (headers → full on status >= 400)
  // can retroactively include upstream_req/upstream_res bodies too.
  let upstreamReq: TraceLeg | undefined
  let upstreamRes: TraceLeg | undefined
  let upstreamResPending: Promise<TraceLeg | undefined> | undefined
  const capture: TraceCaptureUpstream = (cap) => {
    upstreamReq = cap.req
    if (cap.res) upstreamRes = cap.res
    if (cap.res_pending) upstreamResPending = cap.res_pending
  }
  // Type-safe set; helpers retrieve via c.var.trace_capture_upstream.
  ;(c as Context<{ Variables: TraceVar }>).set(
    "trace_capture_upstream",
    capture,
  )

  let threw = false
  let thrown: unknown = null
  try {
    await next()
  } catch (err) {
    threw = true
    thrown = err
  }

  const finishTrace = async (resState: ResponseCaptureState): Promise<void> => {
    // Wait for any pending streaming-upstream capture to finish so the
    // JSONL line has a populated upstream_res.body. 30s ceiling so a
    // wedged upstream stream can never block the writer indefinitely.
    if (upstreamResPending) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const settled = await Promise.race([
          upstreamResPending,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 30_000)
          }),
        ])
        if (settled) upstreamRes = settled
      } catch {
        // Pending capture rejected — keep whatever upstreamRes was set
        // synchronously (probably nothing). Don't block the trace write.
      } finally {
        // Clear the safety timer so the event loop can exit cleanly when
        // the upstream actually resolved before the timeout.
        if (timer) clearTimeout(timer)
      }
    }

    // Effective capture level:
    //   - "full" if operator opted in (via captureLevel above), OR
    //   - "full" if the response was an error (status >= 400) or the
    //     middleware threw — auto-promote so operators can diagnose 5xx /
    //     4xx incidents without having had debug enabled up-front. Serving
    //     "(empty body)" for a 500 is exactly the debugging dead-end this
    //     feature is meant to prevent.
    //   - "headers" otherwise: bodies are dropped from the JSONL line.
    //
    // Every path buffers bodies up to MAX_BODY_BYTES regardless — the
    // decision is what we WRITE, not what we CAPTURE. Success paths pay
    // the buffering cost but bodies get discarded here.
    const streamFailure = (c.var as TelemetryVar).stream_failure
    const isError = threw || c.res.status >= 400 || streamFailure !== undefined
    const effectiveLevel: CaptureLevel =
      level === "full" || isError ? "full" : "headers"

    const stripBody = (leg: TraceLeg | undefined): TraceLeg | undefined => {
      if (!leg) return undefined
      if (effectiveLevel === "full") return leg
      return { ...leg, body: undefined }
    }

    try {
      const traceMeta = (c.var as { trace_meta?: Record<string, unknown> })
        .trace_meta
      writeTrace({
        trace_id: traceId,
        ts: start,
        key_id: key?.id ?? "__noauth__",
        route: c.req.path,
        capture_level: effectiveLevel,
        req:
          effectiveLevel === "full" ? reqLeg : { ...reqLeg, body: undefined },
        upstream_req: stripBody(upstreamReq),
        upstream_res: stripBody(upstreamRes),
        res: {
          status: c.res.status,
          headers: headersToObj(c.res.headers),
          body:
            effectiveLevel === "full" ? bodyOrTruncated(resState) : undefined,
        },
        latency_ms: Date.now() - start,
        meta:
          streamFailure ?
            { ...traceMeta, stream_failure: streamFailure }
          : traceMeta,
      })
    } catch (err) {
      consola.error(`[trace] writeTrace failed (continuing): ${String(err)}`)
    }
  }

  if (threw) {
    void finishTrace({ buf: "", totalBytes: 0, truncated: false })
    throw thrown
  }

  wrapResponseForCapture(c, (state) => {
    void finishTrace(state)
  })
}

// Note on upstream capture: the trace middleware exports a
// TraceCaptureUpstream function via c.var.trace_capture_upstream when debug
// is active. Helpers under src/services/copilot/* call this after each
// upstream fetch to record the proxy→Copilot leg. When debug is NOT active,
// the var is undefined so helpers' branch goes no-op without overhead.
