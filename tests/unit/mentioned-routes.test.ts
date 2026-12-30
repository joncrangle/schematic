import { expect, it } from "vitest";
import type { AlertInterpretationConfig } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { makeTestProvider } from "../helpers/agency-fixtures";

const NOW = Date.parse("2026-12-30T19:00:00Z");
const DAY = 86_400_000;

const read = (
  title: string,
  description?: string,
  sourced: Partial<GenericAlert> = {},
  rules?: AlertInterpretationConfig["rules"],
) =>
  interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        { id: "notice", title, description, startsAt: NOW - 1, updatedAt: NOW - 1, ...sourced },
      ],
    },
    {
      agencyId: "test",
      now: NOW,
      timeZone: "America/New_York",
      manifest: makeTestProvider({
        name: "St. Harbor Transit",
        alertInterpretation: { mentionedRoutes: { "4": "R4", "9": "R9", "14S": "R14S" }, rules },
      }).manifest,
    },
  ).alerts[0]!;

it.each<[string, readonly string[]]>([
  ["Route 9 Delay", ["R9"]],
  ["RiderAlert: Routes 4 & 9 are detoured", ["R4", "R9"]],
  ["Rt. 9 @ 10:00 from Green St. will be running late.", ["R9"]],
  [
    "Routes 4, 9 and 14S detour on Oak Street due to construction until January 4, 2027",
    ["R4", "R9", "R14S"],
  ],
  ["Route 9 stop at Oak St is closed. Sorry for any inconvenience.", ["R9"]],
  [
    "Route 9 delay. Attention Riders: Route 9 is delayed by about 15 minutes. Thank you for riding with St. Harbor Transit.",
    ["R9"],
  ],
  ["Stop Closure on Route 9 SOUTHBOUND", ["R9"]],
])("gives '%s' only the routes it names", (title, routes) => {
  expect(read(title)).toMatchObject({ affectedRouteIds: routes });
});

it.each([
  "We will not operate January 1. Route 9 resumes January 2",
  "We're closed January 1. Route 9 resumes January 2",
  "We are closed January 1. Route 9 resumes January 2",
  "Transit is suspended today due to snow. Route 9 will resume first",
  "Harbor Transit will not operate January 1. Route 9 resumes January 2",
  "Harbor Transit: closed Friday. Route 9 resumes Saturday",
  "Harbor Transit's closed Friday. Route 9 resumes Saturday",
  "Harbor Transit suspended today. Route 9 resumes at noon",
  "Just Route 9 will run today",
  "Nothing but Route 9 is running",
  "Everything but Route 9 is cancelled",
  "Closed today with the exception of Route 9",
  "Closed today aside from Route 9",
  "Closed today save for Route 9",
  "Route 9 will run; the rest will not",
  "Route 9 is cancelled; expect delays elsewhere",
  "Route 9 is cancelled. Expect delays elsewhere",
  "Countywide delays. Route 9 is cancelled",
  "We are running on a Saturday schedule. Route 9 will not run",
  "Saturday schedule today. Route 9 will not run",
  "Several cancellations today including Route 9",
  "Main St bus stop closed. Take Route 9 instead",
  "Main St bus stop closed. Use Route 9",
  "Main St bus stop closed. Riders may use Route 9",
  "Bus stop closed at Main St. Route 9 will stop at Oak",
  "Transfer center closed. Route 9 will board on Oak",
  "Route 9 will board on Oak while the transfer center is closed",
  "Cancelled today: Route 9, Rou…",
  "Cancelled today: Route 9, Rou...",
  "Cancelled today: Route 9, Rou",
  "Delays today: Route 9 and more",
  "Route 9 detours. The ferry is out",
  "Route 9 detours, ferry suspended",
  "Route 9 detours and the ferry is suspended",
  "Route 9 detours, MAX suspended",
  "Route 9 detours - MAX suspended",
  "Route 9, MAX suspended",
  "Route 9, MAX",
  "MAX, Route 9 detour",
  "MAX and Route 9 detour",
  "Route 9 C3 detour",
  "Route 9 / C3 detour",
  "Paratransit suspended. Route 9 detours",
  "Dial-a-ride cancelled. Route 9 detours",
  "Express cancelled. Route 9 detours",
  "Tram cancelled. Route 9 detours",
  "On-demand unavailable. Route 9 detours",
  "Vans are not running. Route 9 detours",
  "Route 9 detours. Gold Express is cancelled",
  "Route 9 detours. Everybody should expect delays",
  "Route 9 detours. Expect delays on MAX",
  "Route 9 detours. This applies to MAX and Smart Ride",
  "Route 9 replaces MAX today",
  "Take Route 9",
  "Use Route 9 instead of MAX",
  "Transfer to Route 9 at Main",
  "No trips today. Route 9 resumes tomorrow",
  "Closed Friday. Route 9 resumes Saturday",
  "Happy New Year! No service January 1. Route 9 resumes January 2",
  "Offices closed January 1. Route 9 will not run",
  "Snow routes in effect. Route 9 will detour",
  "Snow day! Route 9 will operate",
  "Due to snow, transit is suspended. Route 9 will resume first",
  "Due to snow MAX is suspended. Route 9 detours",
  "Route 9 detour. Main St is closed to MAX",
  "Please note MAX is suspended. Route 9 detours",
  "Route 9 detours. Please note that MAX is suspended",
  "Route 9 detours. We apologize that MAX is suspended",
  "Route 9 detours. On Friday MAX is suspended",
  "Route 9 is on time. Delays everywhere",
  "Route 9 runs normally. Cancellations today",
  "Running today: Route 9",
  "Operating today: Route 9",
  "Open January 1: Route 9",
  "Limited operations: Route 9",
  "Holiday schedule: Route 9",
  "Unlike Route 9, MAX is cancelled",
  "Routes 9, 16, MAX and Gold cancelled",
  "9 and MAX cancelled. Route 9 returns Friday",
  "Route 9 is detoured because the Vine is suspended",
  "Route 9 detour Vine suspended",
  "Route 9 will not run because the agency is closed today",
  "Route 9 is cancelled because trips are suspended January 1",
  "Route 9 is detoured No trips January 1",
  "ROUTE 9 HORN SUSPENDED",
  "Routes 9 through 17 are suspended today",
  "Routes 9 through 17 are detoured",
  "Routes 9-22 are detoured",
  "Routes 9..21 delayed",
  "Route 9 is detoured on Main St.No trips on January 1",
  "Route 9 is detoured.Will publish when it reopens",
  "The Tide. Route 9 is suspended",
  "Amazon Express. Route 9 is delayed",
  "9-Gull Rd. Route 9 is detoured",
  "Dial A Ride. Route 9 is detoured",
  "MAX. Route 9 is detoured",
  "Strike Monday. Route 9 is detoured",
  "Shutdown January 1. Route 9 is detoured",
  "Disruptions today. Route 9 is detoured",
  "Driver shortage today. Route 9 is detoured",
  "Sunday hours January 1. Route 9 is detoured",
  "Route 9 is detoured. This Monday there will be no trips",
  "Route 9 is detoured. This Friday, closed",
  "Route 9 is detoured. This Saturday the transit center will be closed",
  "Route 9 is cancelled. The bus will not run January 1",
  "Route 9 is detoured. Harbor Transit stops running at 6 PM on January 1",
  "Route 9 is detoured. There is no public transportation January 1",
  "Route 9 is detoured. Effective January 1 trips end at 6 PM",
  "Route 9 is detoured. On January 1 Sunday hours",
  "Route 9 is detoured. Please plan ahead, last trips leave at 6 PM January 1",
  "Route 9 is detoured. Thank you for your patience as trips run hourly today",
  "Route 9 is suspended; closed January 1",
  "Route 9 is cancelled; delays downtown",
  "Harbor Transit will cancel Route 9 and suspend trips January 1",
  "Route 9 commuter trip is suspended today",
  "Route 9 to Pittsburgh is delayed today",
  "Route 9 is detoured. Expect delays",
  "Route 9 is detoured. Riders should expect cancellations",
  "Route 9 is detoured. All stops are closed",
  "Route 9 is detoured. Main St is closed",
  "Route 9 is available January 1",
  "Route 9 is up and running",
  "Route 9 is not impacted by the closure",
  "Route 9 and connecting trips are delayed",
  "9-Oakwood: use Oak stop. 4-Gull Rd: use Elm stop",
  "Route 9 MAX delayed",
  "Route 9, C detour",
  "Routes 9, 99 detour",
  "Red, Route 9 detour",
  "Route 9 detour on Horn",
  "Route 9 detour…",
  "Route 9 no llega hasta Oak",
])("keeps '%s' as wide as published", (text) => {
  const [first] = text.split(". ");
  const placements = [[text], ["Rider notice", text], [first!, text], ["Route 9 detour", text]];
  for (const [title, description] of placements)
    expect(read(title!, description).affectedRouteIds).toBeUndefined();
});

it("leaves a notice that is severe now or on a later day as published", () => {
  const title = "Route 9 is detoured";
  const severe: AlertInterpretationConfig["rules"] = [
    { match: { textIncludes: ["detoured"] }, result: { kind: "suspension", severity: "severe" } },
  ];
  expect(read(title).affectedRouteIds).toEqual(["R9"]);
  expect(read(title, undefined, { effect: "NO_SERVICE" }).affectedRouteIds).toBeUndefined();
  expect(
    read(title, undefined, { startsAt: NOW + DAY, endsAt: NOW + 2 * DAY }, severe),
  ).toMatchObject({ lifecycle: "upcoming", affectedRouteIds: undefined });
});

it("narrows an agency-wide notice only when its source lists no route", () => {
  const agencyWide = { agencyWide: true, affectsAllRoutes: true } as const;
  const title = "Route 9 is detoured";
  expect(
    read(title, undefined, { ...agencyWide, sourceFields: { reason: "unscoped" } })
      .affectedRouteIds,
  ).toEqual(["R9"]);
  expect(read(title, undefined, agencyWide)).toMatchObject({ scope: "network" });
});
