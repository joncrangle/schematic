import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { AgencyManifest } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

const timeZone = "America/New_York";
const POSTED = "2026-12-22T14:00:00Z";
interface Notice {
  /** Text by language. */
  readonly title: Readonly<Record<string, string>>;
  readonly text: Readonly<Record<string, string>>;
}
type Post = (notice: Notice, now: number) => { readonly source: object; readonly body: string };

/** A feed that gives a start, and is stamped again on every read. */
const gtfs =
  (start?: string): Post =>
  ({ title, text }, now) => {
    const copies = (texts: Notice["text"]) => ({
      translation: Object.entries(texts).map(([language, copy]) => ({ language, text: copy })),
    });
    return {
      source: { type: "gtfs-rt", url: "https://example.test/alerts", format: "json" },
      body: JSON.stringify({
        header: { gtfs_realtime_version: "2.0", timestamp: now / 1000 },
        entity: [
          {
            id: "a",
            alert: {
              header_text: copies(title),
              description_text: copies(text),
              ...(start && { active_period: [{ start: Date.parse(start) / 1000 }] }),
            },
          },
        ],
      }),
    };
  };
/** A page of posts, whose date is both the start and the last change. */
const rss =
  (posted?: string): Post =>
  ({ title, text }) => ({
    source: { type: "rss", url: "https://example.test/alerts", expiryPolicy: "feed-presence" },
    body: `<rss version="2.0"><channel><title>News</title><item><guid>a</guid><title>${Object.values(title)[0]}</title><description>${Object.values(text)[0]}</description>${posted ? `<pubDate>${new Date(posted).toUTCString()}</pubDate>` : ""}</item></channel></rss>`,
  });

async function alertsOn(
  day: string,
  notice: Notice,
  post: Post,
  modes: AgencyManifest["modes"] = ["bus"],
) {
  const now = Date.parse(day.includes("T") ? day : `${day}T17:00:00Z`);
  const { source, body } = post(notice, now);
  const manifest = {
    name: "Elm Transit",
    timezone: timeZone,
    modes,
    ...(modes.includes("subway") && {
      routeInterpretation: {
        routeTypeRules: [{ routeType: "subway" as const, routeIds: ["1", "2"] }],
      },
    }),
  };
  const { alerts } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [source as Parameters<typeof fetchAgencyAlerts>[0]["sources"][number]],
      fetch: (async () => new Response(body)) as unknown as typeof fetch,
      now: () => now,
      timeZone,
      manifest,
      getRouteNames: () =>
        Effect.succeed(new Map(["1", "2", "10", "24"].map((id) => [id, `Route ${id}`]))),
    }),
  );
  return alerts.filter(({ lifecycle }) => lifecycle === "active");
}

async function severeDays(days: readonly string[], ...args: DropFirst<typeof alertsOn>) {
  const severe = await Promise.all(
    days.map(async (day) =>
      (await alertsOn(day, ...args)).some(
        ({ severity, scope }) => severity === "severe" && scope === "network",
      ),
    ),
  );
  return days.filter((_, index) => severe[index]).map((day) => day.slice(5));
}
type DropFirst<F> = F extends (first: never, ...rest: infer Rest) => unknown ? Rest : never;

const HOLIDAYS = ["2026-12-22", "2026-12-24", "2026-12-25", "2026-12-26", "2027-01-01"];
const french = (text: string, title = "Avis"): Notice => ({
  title: { fr: title },
  text: { fr: text },
});

describe("a French notice of days without service", () => {
  it.each([
    ["Aucun service le 25 décembre", ["12-25"]],
    ["Pas de service le vendredi 25 décembre 2026.", ["12-25"]],
    ["VENDREDI, 25 DÉCEMBRE PAS DE SERVICE", ["12-25"]],
    ["25 décembre 2026 : aucun service", ["12-25"]],
    ["Il n’y aura aucun service à Noël et au jour de l’An. Joyeuses fêtes !", ["12-25", "01-01"]],
    [
      "Le service sera interrompu les 24 et 25 décembre 2026 et le 1er janvier 2027",
      ["12-24", "12-25", "01-01"],
    ],
    ["Aucun service du 24 au 26 décembre.", ["12-24", "12-25", "12-26"]],
    [
      "24 décembre : horaire du samedi\nNoël (25 décembre) : aucun service\n26 décembre : horaire régulier",
      ["12-25"],
    ],
    ["Les autobus ne circuleront pas le 25 décembre. Nos bureaux seront fermés.", ["12-25"]],
    [
      "Nous tenons à vous rappeler que le service ne sera pas assuré les 25 et 26 décembre. Nous vous souhaitons, à vous et à vos proches, une joyeuse période des Fêtes!",
      ["12-25", "12-26"],
    ],
    ["Veuillez noter que le service ne sera pas assuré le jour de Noël.", ["12-25"]],
    ["Le service ne sera assuré ni le 25 décembre ni au jour de l’An.", ["12-25", "01-01"]],
    ["Il n’y aura pas de service le 25 décembre et le 1er janvier.", ["12-25", "01-01"]],
    [
      "Il n’y aura pas de service le 25 décembre 2026. Aucun service sur les circuits 10 et 24 le 24 décembre.",
      ["12-25"],
    ],
    // Its weekday is last year's, and only the date says which day ends early.
    [
      "Il n’y aura pas de service les 25 et 26 décembre 2026, ni le 1er janvier 2027. Fermeture hâtive le mercredi 24 décembre. Consultez l'horaire des fermetures hâtives. Parce que la rue Main sera fermée, les autobus en service au 1111, rue Main seront redirigés vers le boulevard St. George après 5 h.",
      ["12-25", "12-26", "01-01"],
    ],
  ])("is severe on those days alone: %s", async (text, expected) => {
    expect(await severeDays(HOLIDAYS, french(text), gtfs(POSTED))).toEqual(expected);
  });

  it("closes a day once the evening service of the day before is over", async () => {
    const notice = french(
      "Il n’y aura pas de service le 1er janvier 2027. Service habituel le 31 décembre jusqu’à 17 h 30. Service spécial de la veille du Nouvel An de 17 h 30 à 2 h du matin sur les circuits 10-Nord et 24-Sud.",
      "Horaire des Fêtes 🎄",
    );
    expect(await severeDays(["2027-01-01"], notice, gtfs(POSTED))).toEqual(["01-01"]);
    expect(
      await severeDays(["2027-01-01T06:00Z", "2027-01-01T08:00Z"], notice, gtfs(POSTED)),
    ).toEqual(["01-01T08:00Z"]);
  });

  it("reads the same beside the operator's English", async () => {
    const notice = {
      title: { en: "Holiday", fr: "Avis" },
      text: { en: "No service on December 25, 2026.", fr: "Aucun service le 25 décembre 2026." },
    };
    expect(await severeDays(HOLIDAYS, notice, gtfs(POSTED))).toEqual(["12-25"]);
  });

  it.each([
    ["Pas de service sur la ligne 5 le 25 décembre."],
    ["Pas de service le 25 décembre, sauf la ligne 5."],
    ["Pas de service le 25 décembre. La ligne 5 circulera."],
    ["Pas de service après 18 h le 25 décembre."],
    ["Pas de service à la clientèle le 25 décembre."],
    ["Pas de service de transport adapté le 25 décembre."],
    ["Pas de service le mardi 25 décembre."],
    ["Pas de service le 25 décembre.", "Ligne 5"],
    ["Le service ne sera pas assuré sur la ligne 5 le 25 décembre."],
    ["Il n’y aura pas de service le 25 décembre, sauf sur le circuit 5."],
    ["Le service de réservation ne sera pas assuré le 25 décembre."],
    [
      "Il n’y aura pas de service le 25 décembre. Les autobus seront redirigés mais circuleront à Noël.",
    ],
  ])("closes nothing for less than everything: %s %s", async (text, title?: string) => {
    expect(await severeDays(HOLIDAYS, french(text, title), gtfs(POSTED))).toEqual([]);
  });

  it.each([
    [french("Pas de service d'autobus le 25 décembre."), "12-25", ["10", "24"]],
    [french("Tous les circuits d'autobus seront fermés le 25 décembre."), "12-25", ["10", "24"]],
    [french("Pas de service d'autobus aujourd'hui."), "12-22", ["10", "24"]],
    [french("Pas de service de métro le 25 décembre."), "12-25", ["1", "2"]],
    [french("Aucun service de métro aujourd'hui."), "12-22", ["1", "2"]],
    [
      { title: { en: "Holiday" }, text: { en: "No bus service on December 25." } },
      "12-25",
      ["10", "24"],
    ],
  ])("stops only the mode it names: %j", async (notice, closed, routes) => {
    const readings = await Promise.all(
      HOLIDAYS.map(async (day) => {
        const alerts = await alertsOn(day, notice, gtfs(POSTED), ["bus", "subway"]);
        return alerts.flatMap(({ severity, scope, affectedRouteIds }) =>
          severity === "severe" ? [[day.slice(5), scope, affectedRouteIds]] : [],
        );
      }),
    );
    expect(readings.flat()).toEqual([[closed, "route", routes]]);
  });
});

describe("a notice in English and Spanish", () => {
  const DATED = "No service on December 25, 2026.";
  it.each<[string, Notice, readonly string[]]>([
    [
      "each in its own field",
      {
        title: { en: "Holiday", es: "Aviso" },
        text: { en: DATED, es: "No habrá servicio el 25 de diciembre de 2026." },
      },
      ["12-25"],
    ],
    [
      "one title for both",
      {
        title: { en: "Holiday" },
        text: {
          en: "No service on December 25 and January 1.",
          es: "No habrá servicio el 25 de diciembre y el 1 de enero.",
        },
      },
      ["12-25", "01-01"],
    ],
    [
      "beside French as well",
      {
        title: { en: "Holiday", fr: "Avis", es: "Aviso" },
        text: {
          en: DATED,
          fr: "Aucun service le 25 décembre 2026.",
          es: "No habrá servicio el 25 de diciembre de 2026.",
        },
      },
      ["12-25"],
    ],
    [
      "one after the other",
      {
        title: { en: "No Service / Sin servicio" },
        text: { en: "No service on Christmas Day. No habrá servicio el día de Navidad." },
      },
      ["12-25"],
    ],
    [
      "today",
      {
        title: { en: "Holiday", es: "Aviso" },
        text: { en: "No service today.", es: "No habrá servicio hoy." },
      },
      ["12-22"],
    ],
  ])("is severe on its days alone: %s", async (_, notice, expected) => {
    expect(await severeDays(HOLIDAYS, notice, gtfs(POSTED))).toEqual(expected);
  });

  it("shows riders both languages as they were published", async () => {
    const text = "No service on Christmas Day. No habrá servicio el día de Navidad.";
    const notice = { title: { en: "Holiday" }, text: { en: text } };
    const alerts = await alertsOn("2026-12-25", notice, gtfs(POSTED));
    expect(new Set(alerts.map(({ description }) => description))).toEqual(new Set([text]));
  });

  // Which copy is right can't be told, so the notice stays severe as its words read.
  it.each([
    "No habrá servicio el 24 de diciembre de 2026.",
    "No habrá servicio el 25 de diciembre de 2026. No hay servicio hasta nuevo aviso.",
  ])("doubts copies that differ: %s", async (es) => {
    const notice = { title: { en: "Holiday", es: "Aviso" }, text: { en: DATED, es } };
    expect(await severeDays(HOLIDAYS, notice, gtfs(POSTED))).toHaveLength(HOLIDAYS.length);
  });
});

describe("a notice that says today", () => {
  const DAYS = ["2026-12-22", "2026-12-23", "2026-12-25"];
  const english = (text: string): Notice => ({ title: { en: "Alert" }, text: { en: text } });

  it.each([
    [english("All routes are closed today."), ["12-22"]],
    [english("No service today due to snow. Roads are icy, please stay home."), ["12-22"]],
    [english("All routes are closed today. Regular service will resume tomorrow."), ["12-22"]],
    [english("No service today and tomorrow."), ["12-22", "12-23"]],
    [french("Aucun service aujourd’hui."), ["12-22"]],
    [{ title: { es: "Aviso" }, text: { es: "No habrá servicio hoy." } }, ["12-22"]],
  ])("means the day it was posted: %j", async (notice, expected) => {
    expect(await severeDays(DAYS, notice, gtfs(POSTED))).toEqual(expected);
    expect(await severeDays(DAYS, notice, rss(POSTED))).toEqual(expected);
  });

  it("keeps the operator's own words", async () => {
    const text = "All routes are closed today due to snow.";
    const alerts = await alertsOn(DAYS[0]!, english(text), gtfs(POSTED));
    expect(new Set(alerts.map(({ description }) => description))).toEqual(new Set([text]));
  });

  // Which day it means can't be told, so it reads as it does without a date.
  it("stops only the buses in French where the source gives no start", async () => {
    const notice = french("Aucun service d'autobus aujourd'hui.");
    const alerts = await alertsOn(DAYS[0]!, notice, gtfs(), ["bus", "subway"]);
    expect(alerts).toMatchObject([
      { severity: "severe", scope: "route", affectedRouteIds: ["10", "24"] },
    ]);
    expect(alerts[0]?.description).toBe(notice.text.fr);
  });

  it("is left alone where the source gives no start", async () => {
    for (const post of [gtfs(), rss()]) {
      expect(await severeDays(DAYS, english("All routes are closed today."), post)).toEqual([]);
      expect(await severeDays(DAYS, english("No service today."), post)).toHaveLength(DAYS.length);
    }
  });

  it.each([
    ["All routes are closed today until noon."],
    ["All routes are closed today. Route 5 will run."],
    ["All routes are closed today, except Route 5."],
    ["The Transportation Center is closed today. Buses are running."],
    ["All Express routes are closed today."],
  ])("closes nothing for less than everything: %s", async (text) => {
    expect(await severeDays(DAYS, english(text), gtfs(POSTED))).toEqual([]);
  });
});
