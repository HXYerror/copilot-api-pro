export function isGeminiModelRoute(path: string): boolean {
  return path.startsWith("/v1beta/models/")
}

export function acceptsGeminiKey(path: string): boolean {
  return path === "/v1beta/models" || isGeminiModelRoute(path)
}

// Gemini SDKs can put keys in URLs. This proxy accepts the header instead,
// but never let a client-supplied query string reach diagnostic sinks.
export function redactGeminiQuery(url: string): string {
  return url.replaceAll(
    /(\/v1beta\/models(?:\/[^?\s]*)?)\?\S*/g,
    "$1?[REDACTED]",
  )
}
