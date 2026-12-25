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

interface Notice {
  readonly id: string;
  readonly title: Copies;
  readonly description: Copies;
  readonly route?: string;
}

async function alertsFor(locale: UiLocale, notices: readonly Notice[], agencyLocale = "en-US") {
  const translated = (copies: Copies) => ({
    translation: Object.entries(copies).map(([language, text]) => ({ language, text })),
  });
  const body = JSON.stringify({
    header: { gtfs_realtime_version: "2.0", timestamp: JANUARY_1 / 1000 },
    entity: notices.map(({ id, title, description, route }) => ({
      id,
      alert: {
        header_text: translated(title),
        description_text: translated(description),
        ...(route && { informed_entity: [{ route_id: route }] }),
      },
    })),
  });
  const { alerts } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [{ type: "gtfs-rt", url: "https://example.test/alerts", format: "json" }],
      fetch: (async () => new Response(body)) as typeof fetch,
      now: () => JANUARY_1,
      timeZone: MANIFEST.timezone,
      locale,
      manifest: { ...MANIFEST, locale: agencyLocale },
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

    const notices = [{ id: "notice", title, description }];
    const english = await alertsFor("en-CA", notices);
    const translated = await alertsFor(locale, notices);

    expect(english).toContainEqual(expect.objectContaining({ severity: "severe" }));
    expect(withoutWords(translated)).toEqual(withoutWords(english));
    const language = locale.slice(0, 2) as "es" | "fr";
    expect(new Set(translated.map((alert) => `${alert.title} ${alert.description}`))).toEqual(
      new Set([`${title[language]} ${description[language]}`]),
    );
  });
  it.each(["en-CA", "fr-CA"] as const)(
    "keeps the operator's own shutdown when its English copy is a stub, for an %s rider",
    async (locale) => {
      const alerts = await alertsFor(
        locale,
        [
          {
            id: "notice",
            title: { fr: "Avis", en: "Notice" },
            description: { fr: "Aucun service aujourd'hui.", en: "Service change" },
          },
        ],
        "fr-CA",
      );

      expect(alerts).toEqual([expect.objectContaining({ severity: "severe" })]);
    },
  );

  it("shows each notice its own translation when their English is the same", async () => {
    const title = { en: "Detour" };
    const description = { en: "Buses are detoured." };
    const alerts = await alertsFor("es-US", [
      { id: "first", title: { ...title, es: "Desvío en la calle 1" }, description, route: "1" },
      { id: "second", title: { ...title, es: "Desvío en la calle 2" }, description, route: "2" },
      { id: "third", title, description, route: "3" },
    ]);

    expect(alerts.map((alert) => [alert.id, alert.title])).toEqual([
      ["first", "Desvío en la calle 1"],
      ["second", "Desvío en la calle 2"],
      ["third", "Detour"],
    ]);
  });
});

describe("a notice published only in Spanish", () => {
  const read = async (title: string, description: string) => {
    const alerts = await alertsFor("en-CA", [
      { id: "notice", title: { es: title }, description: { es: description } },
    ]);
    // The rating is made on English wording, which no rider may see.
    for (const alert of alerts)
      expect([alert.title, alert.description]).toEqual([title, description]);
    return alerts;
  };

  it.each([
    ["Aviso", "No habrá servicio de autobús hoy."],
    ["AVISO", "NO HABRA SERVICIO DE AUTOBUS HOY."],
    ["Aviso", "Los autobuses no operarán hoy debido a la nieve."],
    ["Aviso", "Todo el servicio está suspendido hasta nuevo aviso."],
    ["Año Nuevo", "No habrá servicio de autobús el jueves 1 de enero de 2026."],
  ])("rates a stated shutdown severe: %s, %s", async (title, description) => {
    expect(await read(title, description)).toContainEqual(
      expect.objectContaining({ severity: "severe", lifecycle: "active" }),
    );
  });

  it.each([
    ["Desvío", "La ruta 5 se desviará. Las paradas en Oak no serán atendidas."],
    ["Aviso", "El servicio no está suspendido."],
    ["Aviso", "Nuestra oficina estará cerrada. Los autobuses operan con normalidad."],
  ])("rates an ordinary notice below severe: %s, %s", async (title, description) => {
    for (const alert of await read(title, description)) expect(alert.severity).not.toBe("severe");
  });

  it("lists a closed day once when the operator also posts it in English", async () => {
    const english = {
      id: "english",
      title: { en: "New Year's Day" },
      description: { en: "No bus service on Thursday, January 1, 2026." },
    };
    const spanish = {
      id: "spanish",
      title: { es: "Año Nuevo" },
      description: { es: "No habrá servicio de autobús el jueves 1 de enero de 2026." },
    };
    const severe = async (notices: readonly Notice[]) =>
      (await alertsFor("es-US", notices)).filter((alert) => alert.severity === "severe");

    expect(await severe([spanish])).toHaveLength(1);
    expect((await severe([spanish, english])).map((alert) => alert.title)).toEqual([
      "New Year's Day",
    ]);
  });
});

it.each([
  ["es", "Todas las líneas estarán cerradas el jueves 1 de enero de 2026.", true],
  ["es", "Todas las rutas de autobús estarán cerradas el 1 de enero de 2026.", true],
  ["fr", "Toutes les lignes seront fermées le jeudi 1er janvier 2026. Joyeuses fêtes !", true],
  ["fr", "Tous les services seront suspendus le 2 janvier 2026.", false],
  ["fr", "Toutes les lignes seront fermées le 1er janvier 2026, sauf la ligne 5.", false],
  ["fr", "Toutes les lignes seront fermées le 1er janvier 2026. La ligne 5 circulera.", false],
])("dates a closure of every route worded only in %s: %s", async (language, text, isClosed) => {
  const title = { es: "Aviso", fr: "Avis" }[language]!;
  const alerts = await alertsFor("en-CA", [
    { id: "closed", title: { [language]: title }, description: { [language]: text } },
  ]);

  expect(alerts.some(({ severity }) => severity === "severe")).toBe(isClosed);
  expect(alerts.map(({ description }) => description)).toEqual(alerts.map(() => text));
});
