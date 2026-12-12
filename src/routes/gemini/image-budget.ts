import type Sharp from "sharp"

import type {
  ChatCompletionsPayload,
  ImagePart,
} from "~/services/copilot/create-chat-completions"

export const COPILOT_GEMINI_BODY_LIMIT = 5 * 1024 * 1024
export const COPILOT_GEMINI_COMPRESSION_TARGET = 4 * 1024 * 1024

export class GeminiBodyLimitError extends Error {
  constructor() {
    super(
      "Copilot's 5 MiB request limit could not be met by compressing images. Reduce image size or start a shorter conversation.",
    )
    this.name = "GeminiBodyLimitError"
  }
}

interface ImageGroup {
  input: string
  current: string
  parts: Array<ImagePart>
}

const staticImage = /^data:image\/(jpeg|png|webp);base64,/
const passes = [
  { quality: 78 },
  { quality: 68, edge: 1536 },
  { quality: 58, edge: 1024 },
]

function groupImages(original: ChatCompletionsPayload) {
  const groups = new Map<string, ImageGroup>()
  const payload = {
    ...original,
    messages: original.messages.map((message) => {
      if (!Array.isArray(message.content)) return message
      return {
        ...message,
        content: message.content.map((part) => {
          if (
            part.type !== "image_url"
            || !staticImage.test(part.image_url.url)
          )
            return part
          const input = part.image_url.url
          const copy = { ...part, image_url: { ...part.image_url } }
          const group = groups.get(input) ?? {
            input,
            current: input,
            parts: [],
          }
          group.parts.push(copy)
          groups.set(input, group)
          return copy
        }),
      }
    }),
  }
  return { payload, groups: [...groups.values()] }
}

async function encode(
  sharp: typeof Sharp,
  url: string,
  { quality, edge }: (typeof passes)[number],
) {
  const source = Buffer.from(url.slice(url.indexOf(",") + 1), "base64")
  const image = sharp(source, { limitInputPixels: 24_000_000 })
  const { format, pages } = await image.metadata()
  if (format !== staticImage.exec(url)?.[1] || (pages ?? 1) > 1)
    return undefined
  image.autoOrient()
  if (edge)
    image.resize(edge, edge, { fit: "inside", withoutEnlargement: true })
  const encoded = await image.webp({ quality, effort: 2 }).toBuffer()
  return "data:image/webp;base64," + encoded.toString("base64")
}

function finalizeCompression(
  payload: ChatCompletionsPayload,
  before: number,
  groups: Array<ImageGroup>,
) {
  const body = JSON.stringify(payload)
  const after = Buffer.byteLength(body)
  if (after > COPILOT_GEMINI_BODY_LIMIT) throw new GeminiBodyLimitError()
  return {
    payload,
    body,
    compression: {
      before_bytes: before,
      after_bytes: after,
      images: groups.reduce(
        (count, item) =>
          count + (item.current !== item.input ? item.parts.length : 0),
        0,
      ),
    },
  }
}

/**
 * Budget the exact Copilot JSON after adding defaults. Only replace inline
 * static images; keep text, tool history and image positions intact.
 */
export async function fitGeminiImageBudget(
  original: ChatCompletionsPayload,
  wireBody: string,
  signal?: AbortSignal,
) {
  const before = Buffer.byteLength(wireBody)
  if (before <= COPILOT_GEMINI_BODY_LIMIT)
    return { payload: original, body: wireBody }

  const { payload, groups } = groupImages(original)
  const imageBytes = groups.reduce(
    (total, group) => total + group.input.length * group.parts.length,
    0,
  )
  const fixedBytes = before - imageBytes
  if (fixedBytes >= COPILOT_GEMINI_BODY_LIMIT) throw new GeminiBodyLimitError()
  // Don't chase the soft target if uncompressible content already fills it.
  const target =
    fixedBytes >= COPILOT_GEMINI_COMPRESSION_TARGET ?
      COPILOT_GEMINI_BODY_LIMIT
    : COPILOT_GEMINI_COMPRESSION_TARGET
  const { default: sharp } = await import("sharp")
  const ordered = groups.sort(
    (a, b) => b.input.length * b.parts.length - a.input.length * a.parts.length,
  )
  const skipped = new Set<ImageGroup>()
  let bytes = before
  for (const pass of passes) {
    for (const group of ordered) {
      signal?.throwIfAborted()
      if (skipped.has(group)) continue
      const url = await encode(sharp, group.input, pass).catch(() => undefined)
      signal?.throwIfAborted()
      if (!url) {
        // Never drop images we cannot safely decode.
        skipped.add(group)
        continue
      }
      const saving = group.current.length - url.length
      if (saving <= 0) continue
      group.current = url
      for (const part of group.parts) part.image_url.url = url
      bytes -= saving * group.parts.length
      if (bytes <= target) return finalizeCompression(payload, before, ordered)
    }
  }
  return finalizeCompression(payload, before, ordered)
}
