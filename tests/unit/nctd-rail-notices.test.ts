import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import manifestJson from "~/agencies/us/ca/nctd/manifest.json";
import type { AgencyManifest, AlertSource } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { doesAlertMatchSubscription } from "~/services/notifications/AlertEvaluatorService";

const manifest = manifestJson as unknown as AgencyManifest;
const sources = manifestJson.alerts as unknown as readonly AlertSource[];
const COASTER = "398";
const SPRINTER = "399";
const NOW = Date.parse("2026-12-28T17:00:00Z");
const JANUARY_4 = NOW + 7 * 86_400_000;

/** Reads one made-up notice that selects no route, as the operator's list publishes it. */
async function read(headerText: string, descriptionText = "", now = NOW) {
  const notice = {
    id: "made-up",
    headerText,
    descriptionText,
    effect: "NO_SERVICE",
    informedEntities: [],
    activePeriods: [],
  };
  const { alerts } = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "nctd",
      sources,
      manifest,
      timeZone: manifest.timezone,
      now: () => now,
      fetch: async () => Response.json({ status: "success", data: [notice] }),
    }),
  );
  expect(alerts).toHaveLength(1);
  return alerts[0]!;
}

const follows = (favourites: Partial<PushSubscriptionRecord>): PushSubscriptionRecord => ({
  id: "rider",
  endpoint: "https://push.example.test/rider",
  p256dh: "key",
  auth: "auth",
  locale: "en-CA",
  timezone: "America/Los_Angeles",
  favouriteLines: [],
  favouriteStations: [],
  favouriteSurfaceRoutes: [],
  commuteSchedules: [],
  createdAt: NOW,
  updatedAt: NOW,
  ...favourites,
});

describe("NCTD notices that select no route", () => {
  it.each<[string, string, readonly string[]]>([
    ["SPRINTER service suspended", "COASTER trains are running normally.", [SPRINTER]],
    ["COASTER service is suspended until further notice", "", [COASTER]],
    ["No COASTER trains today", "", [COASTER]],
    ["SPRINTER trains have stopped running", "", [SPRINTER]],
    ["SPRINTER service has been temporarily suspended due to police activity", "", [SPRINTER]],
    ["SPRINTER service suspended between Vista and Escondido", "", [SPRINTER]],
    ["COASTER service has resumed. SPRINTER service is suspended.", "", [SPRINTER]],
    ["COASTER and SPRINTER service suspended", "", [COASTER, SPRINTER]],
    ["Neither COASTER nor SPRINTER trains are running", "", [COASTER, SPRINTER]],
    ["SPRINTER service suspended", "No trains will run today.", [SPRINTER, COASTER]],
    ["SPRINTER service suspended", "Use Route 350 while SPRINTER is suspended.", [SPRINTER]],
  ])("suspend only the lines that stopped: %s %s", async (title, description, lines) => {
    expect(await read(title, description)).toMatchObject({
      kind: "suspension",
      severity: "severe",
      scope: "line",
      affectedLineIds: lines,
      affectedRouteIds: lines,
    });
  });

  it.each([
    ["All NCTD service suspended", "SPRINTER service is suspended until further notice."],
    ["No COASTER, SPRINTER or BREEZE service today", ""],
    ["SPRINTER and BREEZE service suspended", ""],
    ["No BREEZE service today", ""],
    ["SPRINTER service is suspended and Route 302 is not running", ""],
    ["Route 302 is not running", "SPRINTER service is suspended."],
    ["SPRINTER service suspended", "The 5:04 PM Route 302 trip is canceled."],
    ["Route 302 suspended", ""],
    ["Routes 302 and 303 are not running due to flooding", ""],
    ["BREEZE Route 302: no service today", ""],
    ["No service on Route 302", ""],
  ])("keep a wider stop network-wide: %s", async (title, description) => {
    const alert = await read(title, description);

    expect(alert).toMatchObject({ severity: "severe", scope: "network" });
    expect(alert.affectedRouteIds).toBeUndefined();
  });

  it.each([
    ["SPRINTER service has resumed", "SPRINTER service was suspended earlier."],
    ["SPRINTER update", "SPRINTER service was suspended this morning. Trains have resumed."],
    ["SPRINTER delays", "SPRINTER trains are delayed 20 minutes."],
    ["COASTER trip canceled", "The 5:04 PM COASTER train is canceled."],
    ["Escondido station elevator out of service", "SPRINTER service is not affected."],
    ["Carlsbad Village station closed", "COASTER trains are not stopping at Carlsbad Village."],
    ["No SPRINTER service at Escondido station", ""],
    ["BREEZE detour", "Transfer to the SPRINTER at Vista."],
    ["COASTER Connection service suspended", ""],
    [
      "Route 302 detour",
      "Route 302 is not running on Mission Avenue. Use the stop at Main Street.",
    ],
    ["Route 302 delays", "Route 302 buses are delayed 20 minutes."],
    ["Route 302 trip canceled", "The 5:04 PM Route 302 bus is canceled."],
    ["Route 302 canceled at 5:04 PM", ""],
    ["Route 302 stop closed", "No service on Route 302 at Vista Transit Center."],
    ["Stop 1234 on Route 302 is out of service", ""],
    ["Route 302 is running again", "Route 302 service was suspended this morning and has resumed."],
  ])("rate anything less below severe: %s", async (title, description) => {
    expect((await read(title, description)).severity).toBe("degraded");
  });

  it.each([
    "SPRINTER service will be suspended on Monday, January 4",
    "No SPRINTER service on Monday, January 4, 2027",
  ])("suspend the line only on the day stated: %s", async (title) => {
    expect((await read(title)).severity).toBe("degraded");
    expect(await read(title, "", JANUARY_4)).toMatchObject({
      severity: "severe",
      scope: "line",
      affectedLineIds: [SPRINTER],
    });
  });

  it("reach riders of the line and no one else", async () => {
    const alert = await read("SPRINTER service suspended");
    const isTold = (favourites: Partial<PushSubscriptionRecord>) =>
      doesAlertMatchSubscription(alert, follows(favourites), "nctd").matches;

    expect(isTold({ favouriteLines: [{ agencyId: "nctd", lineId: SPRINTER }] })).toBe(true);
    expect(isTold({ favouriteLines: [{ agencyId: "nctd", lineId: COASTER }] })).toBe(false);
    expect(isTold({ favouriteSurfaceRoutes: [{ agencyId: "nctd", routeId: "302" }] })).toBe(false);
  });
});
