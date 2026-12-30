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
  ["Buses on Route 9 run 15 minutes late, as I-95 and SR 12 are closed", ["R9"]],
  ["Run 12 bus will detour and use Route 32", ["R12"]],
  ["Trips on Route 12 are canceled", ["R12"]],
  ["Detour for Routes C, J and 9", ["RC", "RJ", "R9"]],
  ["The Elm Shuttle is out of service from 1 to 3 PM", ["ELM"]],
  ["Harbor Transit will discontinue Route 9", ["R9"]],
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
  "Route 12 is closed by flooding",
  "Detour at 9 Main Street on 12/9/26",
  "Routes 4-9 are detoured",
  "Routes 4, 9 and 99 are detoured",
  "Route 9 and Dial-a-Ride are detoured",
  "Route 9 is detoured. No 4 after 7 PM",
  "Route 9 is detoured. The Oak Street bus is too",
  "Harbor Transit is closed Friday. Route 15 resumes Saturday",
  "Route 9 and all other routes are detoured",
  "Only Route 9 will run on January 1",
  "No trips today except on Route 9",
  "Oak and Elm Shuttle are detoured",
  "Route 9 is detoured. The Oak Line is late",
  "Route 9 is detoured. J is late",
  "Harbor Transit will operate Route 9 on January 1",
])("keeps '%s' network-wide", (title) => {
  expect(read(title)).toMatchObject({ scope: "network", affectedRouteIds: undefined });
});

it("narrows an agency-wide notice only when its source lists no route", () => {
  const agencyWide = { agencyWide: true, affectsAllRoutes: true } as const;
  const title = "Route 9 is detoured";
  expect(
    read(title, undefined, { ...agencyWide, sourceFields: { reason: "unscoped" } }),
  ).toMatchObject({ affectedRouteIds: ["R9"] });
  expect(read(title, undefined, agencyWide)).toMatchObject({ scope: "network" });
});

it("reads a body its page cut short only as far as the title goes", () => {
  const body = "Trips on Route 9 are canceled at 3:15 PM and... Read More...";
  expect(read("Route 9 cancellations", body).affectedRouteIds).toEqual(["R9"]);
  expect(read("Oak Street alert", body)).toMatchObject({ scope: "network" });
  expect(read("Oak Street alert", "Route 9 is detoured. Read More...").affectedRouteIds).toEqual([
    "R9",
  ]);
});
