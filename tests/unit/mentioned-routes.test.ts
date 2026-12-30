import { expect, it } from "vitest";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { interpretSnapshot } from "~/domain/interpretSnapshot";
import { makeTestProvider } from "../helpers/agency-fixtures";

const NOW = Date.parse("2026-12-30T19:00:00Z");
const { manifest } = makeTestProvider({
  name: "Harbor Transit",
  alertInterpretation: {
    lineIds: ["R4", "R9"],
    mentionedRoutes: {
      words: ["route", "run"],
      labels: {
        "4": "R4",
        "9": "R9",
        "12": "R12",
        "15": ["R15", "R15S"],
        C: "RC",
        D: "RD",
        J: "RJ",
      },
      names: { "elm shuttle": "ELM" },
      roadNumbers: ["12", "32"],
    },
  },
});

const read = (title: string, description?: string, sourced: Partial<GenericAlert> = {}) =>
  interpretSnapshot(
    {
      header: { version: "2.0", timestamp: NOW },
      tripUpdates: [],
      vehiclePositions: [],
      alerts: [
        {
          id: "notice",
          title,
          description,
          effect: "DETOUR",
          startsAt: NOW - 1,
          updatedAt: NOW - 1,
          ...sourced,
        },
      ],
    },
    { agencyId: "test", now: NOW, timeZone: "America/New_York", manifest },
  ).alerts[0]!;

it.each<[string, readonly string[]]>([
  ["Service update, 12/15/26: RUNS 4 & 9 are detoured", ["R4", "R9"]],
  ["Route 4 and Route 9 are detoured until 4:15 PM", ["R4", "R9"]],
  ["Buses on Route 9 run 15 minutes late due to a closure on I-95", ["R9"]],
  ["Run 12 bus will detour and use Route 32", ["R12"]],
  ["Trips on Route 12 are canceled", ["R12"]],
  ["Detour for Routes C, J and 9", ["RC", "RJ", "R9"]],
  ["The Elm Shuttle is out of service from 1 to 3 PM", ["ELM"]],
  ["Harbor Transit will discontinue Route 9", ["R9"]],
  ["Route 9 is detoured between Oak St and Elm St. Use the stop at Main St", ["R9"]],
  ["Route 9 will not run on January 1. It will resume January 2", ["R9"]],
])("gives '%s' only the routes it names", (title, routes) => {
  expect(read(title)).toMatchObject({ affectedRouteIds: routes });
  expect(read(title).scope).not.toBe("network");
});

it("reads the whole list when the title is cut inside it", () => {
  expect(
    read("Detour today on Runs 4,…", "Detour today on Runs 4, 9 and 15").affectedRouteIds,
  ).toEqual(["R4", "R9", "R15", "R15S"]);
});

it.each([
  // Not a route, or not only this one
  "Route 12 is closed by flooding",
  "Detour at 9 Main Street on 12/9/26",
  "Routes 4-9 are detoured",
  "Routes 4, 9 and 99 are detoured",
  "Oak and Elm Shuttle are detoured",
  "Route 9 is detoured. No 4 after 7 PM",
  "Route 9 is detoured. J is late",
  "Routes C, A suspended",
  "Routes 9, C3 suspended",
  "Route 9, MAX suspended",
  "Route 9 MAX",
  "4-Oakwood is suspended. Route 9 detour",
  "Red, Elm Shuttle detour",
  "Route 9 detour, Seaside Loop",
  "Seaside Rt 9 is suspended",
  // A loss that names no route it knows
  "MAX is suspended today. Route 9 detours",
  "Ferry suspended. Route 9 detoured",
  "Route 9 is detoured. The Oak Line is late",
  "Route 9 is detoured. Seaside is late",
  "Route 9 is detoured. On Seaside delays are reported",
  "Route 9 is detoured. The Oak Street bus is too",
  "Route 9 and Dial-a-Ride are detoured",
  "Route 9 and all other routes are detoured",
  "Route 9 is cancelled; expect delays elsewhere",
  "Countywide delays. Route 9 is cancelled",
  "Several cancellations including Route 9",
  "We are running on a Saturday schedule. Route 9 will not run",
  // A closed system
  "Harbor Transit is closed Friday. Route 15 resumes Saturday",
  "Harbor Transit operations are suspended. Route 9 resumes at noon",
  "We will not operate January 1. Route 9 resumes January 2",
  "We're closed January 1. Route 9 resumes January 2",
  "Transit is suspended today due to snow. Route 9 will resume first",
  "Route 9 is cancelled. Will not run January 1",
  // The route that still runs
  "Only Route 9 will run on January 1",
  "Just Route 9 will run",
  "Nothing but Route 9 is running",
  "Everything but Route 9 is cancelled",
  "Closed today with the exception of Route 9",
  "Closed today aside from Route 9",
  "No trips today except on Route 9",
  "Route 9 will run; the rest will not",
  "Route 9 is not detoured",
  "Harbor Transit will operate Route 9 on January 1",
  // The way round a loss
  "Main St bus stop closed. Take Route 9 instead",
  "Transfer center closed. Route 9 will board on Oak",
  // Cut or unread text
  "Cancelled today: Route 9, Rou…",
  "Route 9 no llega hasta Oak",
])("keeps '%s' network-wide", (text) => {
  const [first] = text.split(". ");
  for (const [title, description] of [[text], ["Rider notice", text], [first!, text]] as const)
    expect(read(title!, description)).toMatchObject({
      scope: "network",
      affectedRouteIds: undefined,
    });
});

it("narrows an agency-wide notice only when its source lists no route", () => {
  const agencyWide = { agencyWide: true, affectsAllRoutes: true } as const;
  const title = "Route 9 is detoured";
  expect(
    read(title, undefined, { ...agencyWide, sourceFields: { reason: "unscoped" } }),
  ).toMatchObject({ affectedRouteIds: ["R9"] });
  expect(read(title, undefined, agencyWide)).toMatchObject({ scope: "network" });
});

it("keeps a notice network-wide when its page cuts the body short", () => {
  const body = "Trips on Route 9 are canceled at 3:15 PM and... Read More...";
  expect(read("Route 9 cancellations", body)).toMatchObject({ scope: "network" });
  expect(read("Oak Street", "Route 9 is detoured. Read More...").affectedRouteIds).toEqual(["R9"]);
});
