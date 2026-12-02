export interface NormalisedUsage {
  /** Total input, including cache reads and writes. */
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  cache_read_tokens?: number
  cache_creation_tokens?: number
  /** Already included in completion_tokens. */
  reasoning_tokens?: number
  /** Provider-reported cost; never inferred from token counts. */
  total_nano_aiu?: number
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ?
      (value as Record<string, unknown>)
    : {}
}

function count(value: unknown): number | undefined {
  return (
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ) ?
      value
    : undefined
}

const fields = ["input", "output", "cache_read", "cache_write"] as const
type Bucket = (typeof fields)[number]

function billedTokens(details: unknown): Partial<Record<Bucket, number>> {
  const counts: Partial<Record<Bucket, number>> = {}
  if (!Array.isArray(details)) return counts
  for (const raw of details as Array<unknown>) {
    const item = object(raw)
    const field = fields.find((name) => name === item.token_type)
    const tokens = count(item.token_count)
    if (field && tokens !== undefined)
      counts[field] = (counts[field] ?? 0) + tokens
  }
  return counts
}

function knownFields(usage: NormalisedUsage): NormalisedUsage {
  return Object.fromEntries(
    Object.entries(usage).filter(([, value]) => value !== undefined),
  )
}

function readInput(
  native: Record<string, unknown>,
  buckets: Partial<Record<Bucket, number>>,
  anthropic: boolean,
) {
  const inputDetails = object(
    native.prompt_tokens_details ?? native.input_tokens_details,
  )
  const read =
    buckets.cache_read
    ?? count(
      native.cache_read_input_tokens
        ?? native.cache_read_tokens
        ?? inputDetails.cached_tokens,
    )
  const write =
    buckets.cache_write
    ?? count(
      native.cache_creation_input_tokens
        ?? native.cache_creation_tokens
        ?? inputDetails.cache_creation_input_tokens,
    )
  const isAnthropic =
    anthropic
    || "cache_read_input_tokens" in native
    || "cache_creation_input_tokens" in native
  const nativeInput = count(native.prompt_tokens ?? native.input_tokens)
  const uncached = isAnthropic ? (nativeInput ?? buckets.input) : buckets.input
  const input =
    !isAnthropic && nativeInput !== undefined ?
      nativeInput
    : addInputBuckets(uncached, read, write)
  return { input, read, write }
}

function addInputBuckets(uncached?: number, read?: number, write?: number) {
  if (uncached === undefined) return undefined
  return uncached + (read ?? 0) + (write ?? 0)
}

/** Separate context totals from Copilot's mutually exclusive billing buckets. */
export function readCopilotUsage(
  response: unknown,
  protocol?: "anthropic",
): NormalisedUsage {
  const envelope = object(response)
  const native = object(envelope.usage)
  const copilot = object(envelope.copilot_usage)
  const buckets = billedTokens(copilot.token_details)
  const { input, read, write } = readInput(
    native,
    buckets,
    protocol === "anthropic" || envelope.type === "message",
  )
  const outputDetails = object(
    native.completion_tokens_details ?? native.output_tokens_details,
  )
  const output =
    count(native.completion_tokens ?? native.output_tokens) ?? buckets.output
  return knownFields({
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens:
      count(native.total_tokens)
      ?? (input !== undefined && output !== undefined ?
        input + output
      : undefined),
    cache_read_tokens: read,
    cache_creation_tokens: write,
    reasoning_tokens: count(
      native.reasoning_tokens
        ?? outputDetails.reasoning_tokens
        ?? outputDetails.thinking_tokens,
    ),
    total_nano_aiu: count(copilot.total_nano_aiu),
  })
}

/** SSE usage is a snapshot, not an increment. A partial event must not erase known fields. */
export function mergeUsageSnapshot(
  previous: NormalisedUsage | undefined,
  next: NormalisedUsage,
): NormalisedUsage {
  const merged = { ...previous, ...next }
  if (
    next.total_tokens === undefined
    && (next.prompt_tokens !== undefined
      || next.completion_tokens !== undefined)
    && merged.prompt_tokens !== undefined
    && merged.completion_tokens !== undefined
  ) {
    merged.total_tokens = merged.prompt_tokens + merged.completion_tokens
  }
  return merged
}

export function readChatChunkUsage(event: unknown): NormalisedUsage {
  const usage = readCopilotUsage(event)
  const choices = object(event).choices
  // Carbon can emit an all-zero placeholder on a content chunk.
  if (
    Array.isArray(choices)
    && choices.length > 0
    && Object.values(usage).every((value) => value === 0)
  )
    return {}
  return usage
}

/** Anthropic reports cumulative input/cache counters across start and delta. */
export function collectAnthropicUsage(
  event: unknown,
  snapshot: Record<string, unknown>,
): NormalisedUsage {
  const data = object(event)
  const message = object(data.message)
  const usage = object(message.usage ?? data.usage)
  const billing = object(message.copilot_usage ?? data.copilot_usage)
  Object.assign(snapshot, usage)
  // Later message_stop/ping events carry no usage and must not overwrite
  // a complete billing snapshot with an earlier partial native count.
  if (Object.keys(usage).length === 0 && Object.keys(billing).length === 0)
    return {}
  return readCopilotUsage(
    { usage: snapshot, copilot_usage: billing },
    "anthropic",
  )
}

/** Responses usage is nested in terminal SSE events, with billing possibly on the envelope. */
export function readResponsesEventUsage(
  event: unknown,
  eventType?: string,
): NormalisedUsage {
  const data = object(event)
  const type = eventType || data.type
  if (
    type !== "response.completed"
    && type !== "response.incomplete"
    && type !== "response.failed"
  )
    return {}
  const response = object(data.response)
  return readCopilotUsage({
    usage: response.usage ?? data.usage,
    copilot_usage: {
      ...object(data.copilot_usage),
      ...object(response.copilot_usage),
    },
  })
}
