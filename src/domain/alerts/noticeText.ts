/** Compares two published texts as a rider would read them. */
export function normalizedNoticeText(text: string | undefined): string {
  return (text ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
}
