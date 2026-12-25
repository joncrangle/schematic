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
  const now = Date.parse(`${day}T17:00:00Z`);
  const { source, body } = post(notice, now);
  const manifest = { name: "Elm Transit", timezone: timeZone, modes };
  const { alerts } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [source as Parameters<typeof fetchAgencyAlerts>[0]["sources"][number]],
      fetch: (async () => new Response(body)) as unknown as typeof fetch,
      now: () => now,
      timeZone,
      manifest,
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
  ])("is severe on those days alone: %s", async (text, expected) => {
    expect(await severeDays(HOLIDAYS, french(text), gtfs(POSTED))).toEqual(expected);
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
  ])("closes nothing for less than everything: %s %s", async (text, title?: string) => {
    expect(await severeDays(HOLIDAYS, french(text, title), gtfs(POSTED))).toEqual([]);
  });

  it("reads as the English does where other modes run", async () => {
    const readings = await Promise.all(
      [
        french("Pas de service d'autobus le 25 décembre."),
        { title: { en: "Holiday" }, text: { en: "No bus service on December 25." } },
        french("Pas de service de métro le 25 décembre."),
      ].map((notice) => severeDays(HOLIDAYS, notice, gtfs(POSTED), ["bus", "subway"])),
    );
    expect(readings).toEqual([["12-25"], ["12-25"], []]);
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
