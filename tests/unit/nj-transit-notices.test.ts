import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import busManifest from "~/agencies/us/nj/njt-bus/manifest.json";
import railManifest from "~/agencies/us/nj/njt-rail/manifest.json";
import type { AgencyManifest, AlertSource } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

const NOW = Date.parse("2026-12-28T17:00:00Z");

/** Reads one made-up notice, published under a route as the operator's feed does. */
async function read(
  manifestJson: unknown,
  text: string,
  routeId: string,
  header = text,
  now = NOW,
) {
  const manifest = manifestJson as AgencyManifest;
  const [source] = (manifestJson as { alerts: readonly AlertSource[] }).alerts;
  const translated = (words: string) => ({ translation: [{ text: words, language: "en" }] });
  const { alerts } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: manifest.id,
      sources: [{ ...source, format: "json", auth: { type: "none" } } as AlertSource],
      manifest,
      timeZone: manifest.timezone,
      now: () => now,
      fetch: async () =>
        Response.json({
          header: { gtfs_realtime_version: "2.0", timestamp: now / 1_000 },
          entity: [
            {
              id: "made-up",
              alert: {
                header_text: translated(header),
                description_text: translated(text),
                active_period: [{ start: now / 1_000 - 3_600, end: now / 1_000 + 36_000 }],
                informed_entity: [{ route_id: routeId }],
              },
            },
          ],
        }),
    }),
  );
  expect(alerts).toHaveLength(1);
  const { severity, scope, affectedRouteIds } = alerts[0]!;
  return { isSevere: severity === "severe", isNetwork: scope === "network", affectedRouteIds };
}

const only = (routeId: string, isSevere: boolean) => ({
  isSevere,
  isNetwork: false,
  affectedRouteIds: [routeId],
});

describe("NJ TRANSIT Rail notices", () => {
  it.each([
    [
      "Raritan Valley Line train #5432 is disabled near Westfield. Service is suspended in both directions.",
      "16",
    ],
    ["NEC train 3850 is cancelled and all Northeast Corridor service is suspended", "10"],
    ["All Port Jervis Line trains are cancelled", "6"],
    ["Port Jervis Line trains are cancelled due to a storm.", "6"],
    ["Port Jervis Line rail service is cancelled until further notice", "6"],
    ["There is no rail service on the Pascack Valley Line.", "14"],
    ["No Pascack Valley Line trains will operate today.", "14"],
    [
      "Morris & Essex Line rail service is suspended. Customers may use the Northeast Corridor or Raritan Valley Line.",
      "7",
    ],
    [
      "Pascack Valley Line train #1614 struck a tree. All Pascack Valley Line trains are cancelled.",
      "14",
    ],
    ["RVL train 5432 is cancelled. The entire Raritan Valley Line is suspended.", "16"],
    ["RVL train 5432 is disabled at Westfield; the line is suspended.", "16"],
    ["RVL train 5432 has derailed. Raritan Valley Line suspended.", "16"],
    ["No trains on the Raritan Valley Line due to the storm.", "16"],
    ["Raritan Valley Line is closed due to the storm.", "16"],
    ["Raritan Valley Line is cancelled for the rest of the day.", "16"],
    ["Raritan Valley Line: all trains cancelled due to the storm.", "16"],
    ["As of 5:00 PM, Raritan Valley Line service is cancelled.", "16"],
    ["There are no trains running on the Pascack Valley Line this evening.", "14"],
    ["Port Jervis Line service has ended early because of the storm.", "6"],
    [
      "Raritan Valley Line service has resumed. Pascack Valley Line service remains suspended.",
      "14",
    ],
    ["Raritan Valley Line trains are not running due to a power problem.", "16"],
    ["The Princeton Shuttle is not operating. Buses are replacing trains.", "15"],
    ["The 5:01 PM train from Newark derailed and Raritan Valley Line service is suspended.", "16"],
    ["Atlantic City Rail Line is shut down until further notice.", "1"],
    ["Raritan Valley Line: service suspended in both directions.", "16"],
    ["No rail service on the Gladstone Branch until further notice.", "8"],
    [
      "Raritan Valley Line trains 5432 and 5434 are cancelled and all other trains are suspended.",
      "16",
    ],
    ["Raritan Valley Line trains have stopped running because of ice.", "16"],
    ["Due to an elevator fire at Newark Penn, Raritan Valley Line service is suspended.", "16"],
    ["Parking at Union is free and all Raritan Valley Line trains are suspended.", "16"],
    ["Ticket sales are suspended. NJ TRANSIT will not operate rail service today.", "16"],
    ["Raritan Valley Line trains and ticket machines are not operating.", "16"],
    ["Ticket machines and trains are not operating on the Raritan Valley Line.", "16"],
    ["Raritan Valley Line tickets will be honored on buses while service is suspended.", "16"],
    [
      "Tickets are being cross-honored by PATH while trains are suspended on the Raritan Valley Line.",
      "16",
    ],
    ["While Raritan Valley Line service is suspended, tickets will be honored on buses.", "16"],
    [
      "Cross-honoring is in effect with PATH as service is suspended on the Raritan Valley Line.",
      "16",
    ],
    ["Tickets will be honored on buses since Raritan Valley Line trains are not operating.", "16"],
    [
      "Tickets will be honored on buses due to the suspension of Raritan Valley Line service.",
      "16",
    ],
    ["Parking lot flooding at Union has suspended Raritan Valley Line service.", "16"],
  ])("states a suspension of its own line: %s", async (text, routeId) => {
    expect(await read(railManifest, text, routeId)).toEqual(only(routeId, true));
  });

  it.each([
    ["Raritan Valley Line train #5432 is cancelled due to equipment problems.", "16"],
    ["NEC train #3841, the 12:01 PM departure from PSNY, will not operate today.", "10"],
    ["NEC train #3841, the 12:01 PM service to Trenton, is cancelled.", "10"],
    [
      "NEC train #3841, the 12:01 PM departure from PSNY, is cancelled following an earlier suspension.",
      "10",
    ],
    ["The 12:01 PM Northeast Corridor service from PSNY is cancelled.", "10"],
    ["Port Jervis Line trains 51 and 53 are cancelled.", "6"],
    ["Several Port Jervis Line trains are cancelled.", "6"],
    ["Port Jervis Line service is not cancelled.", "6"],
    ["RVL trains 5432 and 5434 will not operate today.", "16"],
    ["The 5:01 PM Raritan Valley Line train from Newark will not operate today.", "16"],
    ["Raritan Valley Line service is no longer suspended.", "16"],
    [
      "Raritan Valley Line rail service has resumed. Service was suspended due to a disabled train.",
      "16",
    ],
    ["Raritan Valley Line trains 5432, 5434 and 5436 are cancelled this evening.", "16"],
    ["The 5:01 PM and 5:31 PM Raritan Valley Line trains are cancelled.", "16"],
    ["Raritan Valley Line service has been restored after an earlier suspension.", "16"],
    ["Raritan Valley Line service may be suspended if the storm worsens.", "16"],
    ["Raritan Valley Line train 5432 will not stop at Westfield.", "16"],
    ["The ticket office at Westfield on the Raritan Valley Line is closed.", "16"],
    ["The suspension of Raritan Valley Line service has been lifted.", "16"],
    [
      "Raritan Valley Line trains are operating on or close to schedule. No trains are cancelled.",
      "16",
    ],
    ["Cross-honoring on the Raritan Valley Line has been suspended.", "16"],
    ["Some Raritan Valley Line trains will not operate today.", "16"],
    ["Raritan Valley Line service is running again. It was suspended this morning.", "16"],
    ["Raritan Valley Line train 5432 was cancelled. Service is not suspended.", "16"],
    ["Raritan Valley Line ticket vending machines at Union are not operating.", "16"],
    ["Ticket machines on the Raritan Valley Line are not operating.", "16"],
    ["Elevator service at Union on the Raritan Valley Line is shut down.", "16"],
    ["Parking at Union on the Raritan Valley Line is suspended.", "16"],
    ["Cross-honoring is suspended because Raritan Valley Line service has resumed.", "16"],
    ["Ticket sales are suspended while machines on the Raritan Valley Line are replaced.", "16"],
    ["Tickets will be honored on buses while Raritan Valley Line trains are delayed.", "16"],
    ["NJ TRANSIT has suspended ticket sales on Raritan Valley Line trains.", "16"],
  ])("keeps some trains a delay at most: %s", async (text, routeId) => {
    expect(await read(railManifest, text, routeId)).toEqual(only(routeId, false));
  });

  it("rates a stated closed day severe on that day", async () => {
    const text = "Weekday-only Raritan Valley Line trains are cancelled on December 31.";
    const on = (day: string) => read(railManifest, text, "16", text, Date.parse(day));
    expect(await on("2026-12-31T17:00:00Z")).toEqual(only("16", true));
  });
});

describe("NJ TRANSIT Bus notices", () => {
  // The feed's header is only the route's number.
  const readBus = (text: string, routeId = "62") => read(busManifest, text, routeId, routeId);

  it.each([
    "No service on Route 62",
    "There is no bus service on Route 62 due to snow",
    "No service on bus route no. 62 until further notice.",
    "Beginning at 8:00 PM, bus route 62 will not operate",
    "Bus route 62 will not operate after 8:00 PM due to snow.",
    "Bus route 62 is suspended. Route 10 is on detour.",
    "Route 62 is on detour until 6:00 PM. Route 62 service is suspended after that.",
    "Route 62 service is cancelled today",
    "All Route 62 trips are cancelled due to snow.",
    "Bus route no. 62 is cancelled until further notice.",
    "There will be no Route 62 service on Tuesday.",
    "Route 62 has ended service early due to snow. No further trips will operate.",
    "Route 62 is not operating due to the storm.",
    "No buses are running on Route 62 due to flooding.",
    "Routes 62 and 64 are suspended until further notice.",
    "Route 64 service has resumed. Route 62 remains suspended.",
    "The 5:15 PM Route 62 trip is cancelled. All Route 62 service is suspended after 6:00 PM.",
    "Bus route no. 62 service has been discontinued for the day.",
    "Bus service on Route 62 is suspended in both directions.",
    "Route 62 is on detour. Effective 8:00 PM, no Route 62 buses will operate.",
    "No further Route 62 trips will operate tonight.",
    "Route 62: service suspended due to snow.",
    "Due to ice, Route 62 has stopped running until conditions improve.",
    "Due to an elevator fire at the terminal, Route 62 is suspended.",
    "The bus shelter is closed and Route 62 is suspended.",
    "Parking is suspended. Buses will not operate tonight.",
    "Route 62, trip 14, will not operate today. Route 62 is suspended after 6:00 PM.",
    "Cross-honoring is in effect with PATH because Route 62 is suspended.",
    "Tickets for Route 62 will be honored on Route 25 because Route 62 is suspended.",
    "Tickets for Route 62 will be honored by PATH while Route 62 is suspended.",
    "Because Route 62 is suspended, tickets will be honored on Route 25.",
    "Route 62 is suspended, and cross-honoring is in effect with PATH.",
    "Parking lot flooding at the terminal has suspended Route 62 service.",
  ])("states a suspension of its own route: %s", async (text) => {
    expect(await readBus(text)).toEqual(only("62", true));
  });

  it.each([
    "Bus route no. 62, the 5:15 PM departure from Newark Penn Station, is cancelled.",
    "The 5:15 PM Route 62 trip from Newark Penn Station will not operate.",
    "Route 62, the 5:15 PM departure from Newark, will not operate due to operator availability.",
    "The 5:15 PM Route 62 service from Newark Penn Station is cancelled.",
    "Two Route 62 trips are cancelled this evening.",
    "Bus route 62 will operate on a detour. No service on Elm St. between Oak St. and Main St.",
    "Bus route no. 62 will not operate on Elm St. due to flooding.",
    "Bus route 62 will operate on a detour. Service on Elm St. is suspended.",
    "Route 62 service is not cancelled.",
    "Route 62 is no longer suspended.",
    "Route 62 is not suspended.",
    "Route 62 stop at Broad St. is suspended.",
    "The following Route 62 trips will not operate: 5:15 PM, 6:15 PM.",
    "Route 62 service has resumed. It was suspended due to flooding.",
    "The suspension of Route 62 has been lifted.",
    "Route 62 may be suspended if the snow continues.",
    "Some Route 62 trips will not operate this evening.",
    "Route 62 trips at 5:15 PM and 6:15 PM are cancelled.",
    "The Route 62 stop on Market St. is closed.",
    "Route 62 will not serve Newark Penn Station.",
    "Bus route no. 62 is on detour. No service to Elm St.",
    "Route 62 buses are no longer on detour. No trips are cancelled.",
    "Route 62 will not stop at Broad St. and Market St.",
    "Route 62 is running normally. Service on Route 64 is not suspended.",
    "Cross-honoring on Route 62 has been suspended.",
    "Bus shelter at Broad St. on Route 62 is out of service.",
    "Ticket machines on Route 62 are not operating.",
    "Route 62, trip 14, will not operate today.",
    "Trip 14 on Route 62 is cancelled.",
    "Route 62 buses have stopped running on Elm St.",
    "Cross-honoring is suspended as Route 62 is running normally.",
    "Tickets for Route 62 will be honored on Route 25 because the 5:15 PM Route 62 trip is cancelled.",
    "NJ TRANSIT has suspended ticket sales on Route 62.",
  ])("keeps one departure or street a delay at most: %s", async (text) => {
    expect(await readBus(text)).toEqual(only("62", false));
  });
});
