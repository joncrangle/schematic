import { describe, expect, it } from "vitest";
import { SUPPORTED_UI_LOCALES } from "~/domain/locale";
import { loadLocaleDictionary } from "~/i18n/catalog";
import { en, type TranslationEntry, type TranslationKey } from "~/i18n/en";
import { US_SPELLING } from "~/i18n/usSpelling";

describe("locale dictionary registry", () => {
  it.each(SUPPORTED_UI_LOCALES)("loads the complete $tag dictionary", async ({ tag }) => {
    const dictionary = await loadLocaleDictionary(tag);
    expect(Object.keys(dictionary).sort()).toEqual(Object.keys(en).sort());
  });

  it("rejects a translation that changes required interpolation parameters", async () => {
    const dictionary = { "Line {{name}}": "Ligne {{id}}" };

    await expect(
      loadLocaleDictionary("fr-CA", { "fr-CA": async () => dictionary }),
    ).rejects.toThrow(/parameters/);
  });
});

describe("American spelling overrides", () => {
  const messagesOf = (entry: TranslationEntry) =>
    typeof entry === "string" ? [entry] : Object.values(entry);
  const parametersOf = (message: string) =>
    [...message.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();

  it("changes only spelling and keeps each message's parameters", () => {
    const overrides = Object.entries(US_SPELLING) as [TranslationKey, TranslationEntry][];
    expect(
      overrides.filter(
        ([key, entry]) =>
          entry === en[key] ||
          parametersOf(messagesOf(entry).join()).join() !==
            parametersOf(messagesOf(en[key]).join()).join(),
      ),
    ).toEqual([]);
  });
});
