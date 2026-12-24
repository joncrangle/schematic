import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { UiLocale } from "~/domain/locale";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

type Copies = Readonly<Record<string, string>>;
const MANIFEST = {
  locale: "en-US",
  timezone: "America/New_York",
  alertInterpretation: undefined,
};
const JANUARY_1 = Date.parse("2026-01-01T18:00:00Z");

async function alertsFor(locale: UiLocale, title: Copies, description: Copies) {
  const translated = (copies: Copies) => ({
    translation: Object.entries(copies).map(([language, text]) => ({ language, text })),
  });
  const body = JSON.stringify({
    header: { gtfs_realtime_version: "2.0", timestamp: JANUARY_1 / 1000 },
    entity: [
      {
        id: "notice",
        alert: { header_text: translated(title), description_text: translated(description) },
      },
    ],
  });
  const { alerts } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [{ type: "gtfs-rt", url: "https://example.test/alerts", format: "json" }],
      fetch: (async () => new Response(body)) as typeof fetch,
      now: () => JANUARY_1,
      timeZone: MANIFEST.timezone,
      locale,
      manifest: MANIFEST,
    }),
  );
  return alerts;
}

const withoutWords = (alerts: Awaited<ReturnType<typeof alertsFor>>) =>
  alerts.map(({ title: _title, description: _description, ...reading }) => reading);

describe("a notice published in several languages", () => {
  it.each(["es-US", "fr-CA"] as const)("reads the same for an %s rider", async (locale) => {
    const title = {
      en: "New Year's Day",
      es: "Día de Año Nuevo",
      fr: "Jour de l'An",
    };
    const description = {
      en: "There will be no bus service on Thursday, January 1, 2026. Offices will be closed.",
      es: "No habrá servicio de autobús el jueves 1 de enero de 2026. Las oficinas estarán cerradas.",
      fr: "Il n'y aura pas d'autobus le jeudi 1er janvier 2026. Les bureaux seront fermés.",
    };

    const english = await alertsFor("en-CA", title, description);
    const translated = await alertsFor(locale, title, description);

    expect(english).toContainEqual(expect.objectContaining({ severity: "severe" }));
    expect(withoutWords(translated)).toEqual(withoutWords(english));
    const language = locale.slice(0, 2) as "es" | "fr";
    expect(new Set(translated.map((alert) => `${alert.title} ${alert.description}`))).toEqual(
      new Set([`${title[language]} ${description[language]}`]),
    );
  });
});
