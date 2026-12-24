import { describe, expect, it } from "vitest";
import { normalizeLocale } from "~/domain/locale";

describe("UI locale negotiation", () => {
  it.each([
    ["fr", "fr-CA"],
    ["fr-FR", "fr-CA"],
    ["FR-ca", "fr-CA"],
    ["es-419", "es-US"],
    ["en", "en-CA"],
    ["en-US", "en-CA"],
    ["de-DE", "en-CA"],
    [null, "en-CA"],
  ] as const)("normalizes %s to %s", (input, expected) => {
    expect(normalizeLocale(input)).toBe(expected);
  });
});
