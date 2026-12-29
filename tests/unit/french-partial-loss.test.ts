import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { AgencyManifest } from "~/agencies/types";
import { toServiceAlerts } from "~/domain/serviceAlerts";
import type { InterpretationSchematic } from "~/domain/interpretSnapshot";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

const NOW = Date.parse("2026-12-22T17:00:00Z");
const line = (id: string, name: string) => ({ id, name, color: "#000000", points: [] });
const schematic: InterpretationSchematic = {
  stations: [],
  lines: [line("5", "Ligne 5 - Bleue"), line("1", "Ligne 1 - Verte"), line("VH", "11 - Érables")],
};

interface Words {
  readonly fr: string;
  readonly en?: string;
}
const copies = ({ fr, en }: Words) => ({
  translation: [
    { language: "fr", text: fr },
    ...(en === undefined ? [] : [{ language: "en", text: en }]),
  ],
});

async function read(text: Words, title: Words = { fr: "Avis" }, selector?: object, now = NOW) {
  const body = JSON.stringify({
    header: { gtfs_realtime_version: "2.0", timestamp: now / 1000 },
    entity: [
      {
        id: "a",
        alert: {
          header_text: copies(title),
          description_text: copies(text),
          ...(selector && { informed_entity: [selector] }),
        },
      },
    ],
  });
  const manifest: Pick<AgencyManifest, "name" | "locale" | "timezone" | "modes"> = {
    name: "Transport Orme",
    locale: "fr-CA",
    timezone: "America/Montreal",
    modes: ["bus"],
  };
  const { alerts } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "fictional",
      sources: [{ type: "gtfs-rt", url: "https://example.test/alerts", format: "json" }],
      fetch: (async () => new Response(body)) as unknown as typeof fetch,
      now: () => now,
      timeZone: manifest.timezone,
      manifest,
      schematic,
    }),
  );
  return alerts;
}
const reading = async (...args: Parameters<typeof read>) =>
  (await read(...args)).map(({ severity, scope, affectedRouteIds = [] }) => [
    severity,
    scope,
    ...affectedRouteIds,
  ]);

describe("a French notice that loses part of the network", () => {
  it.each([
    ["Aucun service sur la ligne 5", ["5"]],
    ["Pas de service sur la ligne 5.", ["5"]],
    ["Le service ne sera pas assuré sur la ligne 5.", ["5"]],
    ["Il n’y a aucun service d’autobus aujourd’hui sur le circuit 5.", ["5"]],
    ["Aucun service sur les lignes 1 et 5.", ["1", "5"]],
    ["Aucun service sur la ligne verte en raison d’un incident.", ["1"]],
    ["Aucun service sur la ligne 11.", ["VH"]],
    ["Ligne 5 : aucun service", ["5"]],
    ["Parcours 5 - pas de service", ["5"]],
    ["Aucun service sur la ligne 5, mais les autres lignes circulent.", ["5"]],
    ["Aucun service sur la ligne 99.", []],
    ["Aucun service sur le circuit du centre-ville.", []],
    // Its lines aren't named.
    ["Aucun service dans le secteur Nord.", []],
  ])("reaches only the lines it names: %s", async (text, routes) => {
    expect(await reading({ fr: text })).toEqual([["severe", "route", ...routes]]);
  });

  it.each(["Aucun service à l’arrêt 1234.", "Pas de service aux arrêts 12 et 14."])(
    "reaches only the stops it names: %s",
    async (text) => {
      expect(await reading({ fr: text })).toEqual([["severe", "station"]]);
    },
  );

  it("takes the line from the title, the feed or a copy in English", async () => {
    const [titled, routed, agencyWide, bilingual] = await Promise.all([
      reading({ fr: "Aucun service." }, { fr: "Ligne 5" }),
      reading({ fr: "Pas de service sur la ligne 77." }, undefined, { route_id: "77" }),
      reading({ fr: "Aucun service sur la ligne 5." }, undefined, { agency_id: "orme" }),
      reading(
        { fr: "Aucun service sur la ligne 5.", en: "No service on line 5." },
        { fr: "Aucun service", en: "No service" },
      ),
    ]);
    expect({ titled, routed, agencyWide, bilingual }).toEqual({
      titled: [["severe", "route", "5"]],
      routed: [["severe", "route", "77"]],
      agencyWide: [["severe", "route", "5"]],
      bilingual: [["severe", "route", "5"]],
    });
  });

  it.each([
    "Le service ne sera pas assuré sur la ligne 5 les 25 et 26 décembre.",
    "Rappel : aucun service sur la ligne 5 le 25 décembre, ni le 26 décembre.",
  ])("reaches its lines on the days it names alone: %s", async (text) => {
    const on = async (day: string) => {
      const time = Date.parse(`2026-12-${day}T17:00:00Z`);
      const alerts = await read({ fr: text }, undefined, undefined, time);
      return alerts.map(({ lifecycle, severity, scope }) => [lifecycle, severity, scope].join(" "));
    };
    expect(await Promise.all(["22", "25", "26", "28"].map(on))).toEqual([
      ["upcoming normal route"],
      ["active severe route"],
      ["active severe route"],
      ["expired severe route"],
    ]);
  });

  it("is not shown as systemwide where its line is unknown", async () => {
    const [shown] = toServiceAlerts(await read({ fr: "Aucun service sur la ligne 99." }));
    expect(shown).toMatchObject({ scope: "line", badges: [{ name: "Certain routes" }] });
  });

  it.each([
    "Aucun service.",
    "Aucun service sur le réseau.",
    "Aucun service sur l’ensemble des lignes.",
    "Aucun service sur toutes les lignes.",
    "Aucun service sur les lignes d’autobus.",
    "Aucun service, sauf sur la ligne 5.",
    "Aucun service. La ligne 5 circule.",
    "Aucun service sur la ligne 5. Aucun service ailleurs.",
    "Aucun service sur la ligne 5 ni ailleurs.",
    "Aucun service sur la ligne 5 et sur les autres lignes.",
  ])("stays network-wide where more may be lost: %s", async (text) => {
    expect(await reading({ fr: text })).toEqual([["severe", "network"]]);
  });

  it.each([
    "Pas de service sur la ligne 5.",
    "Il n’y aura pas de service de train GO sur les lignes de Cèdre ou de Pin.",
  ])("leaves the feed's own line running when another is lost: %s", async (text) => {
    expect(await reading({ fr: text }, undefined, { route_id: "1" })).toEqual([
      ["normal", "route", "1"],
    ]);
  });

  it.each(["Pas de service à la clientèle.", "Service normal sur la ligne 5."])(
    "is no loss of service: %s",
    async (text) => {
      const [[severity] = []] = await reading({ fr: text });
      expect(severity).not.toBe("severe");
    },
  );
});
