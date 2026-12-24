import { expect, it } from "vitest";
import { findOutdatedTimetables } from "../../scripts/lib/live-timetable-check";

const row = (agency_id: string, route_id: string, ...trips: string[]) => ({
  agency_id,
  route_id,
  trip_ids: JSON.stringify(trips),
});
const live = (routeId: string | undefined, ...tripIds: string[]) =>
  tripIds.map((tripId) => ({ tripId, ...(routeId ? { routeId } : {}) }));

it("reports only agencies whose published feed holds the live trips D1 lacks", async () => {
  const trips = new Map([
    ["current", live("1", "a", "b", "c")],
    ["republished", live(undefined, "x", "y", "z")],
    ["never-published", live("1", "x", "y", "z")],
    ["same-feed", live("1", "x", "y", "z")],
    ["excluded-route", live("9", "x", "y", "z")],
    ["unreachable", live("1", "x", "y", "z")],
    ["quiet", []],
  ]);
  const result = await findOutdatedTimetables(trips, {
    readTrips: async (ids) => ids.map((id) => row(id, "1", "a", "b", "c")),
    readHashes: async () => new Map([["same-feed", "applied"]]),
    readPublishedTrips: async (id, applied) => {
      if (applied) return undefined;
      if (id === "unreachable") throw new Error("down");
      return [row(id, "1", ...(id === "republished" ? ["x", "y", "z"] : ["d"]))];
    },
  });
  expect(result).toEqual({
    outdated: ["republished"],
    unmatched: ["never-published", "same-feed"],
    unread: ["unreachable"],
  });
});
