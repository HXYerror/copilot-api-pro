const credits = new Intl.NumberFormat("en", { maximumFractionDigits: 9 })

export function formatCredits(nanoAiu: number | null | undefined): string {
  return typeof nanoAiu === "number" ? credits.format(nanoAiu / 1e9) : "—"
}
