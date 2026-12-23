import { describe, expect, it } from "vitest";
import { fetchOpenTripPlannerArrivals } from "~/infrastructure/realtime/opentripplanner/opentripplannerSource";

const serviceDay = 1_800_000_000;
const now = (serviceDay + 3600) * 1000;
const feed = {
  kind: "opentripplanner" as const,
  format: "json" as const,
  url: "https://sample.test/graphql",
  feedId: "SAMPLE",
  routeIds: ["10"],
};
const row = (overrides: object = {}, route = "SAMPLE:10") => ({
  serviceDay,
  headsign: "North",
  realtime: true,
  scheduledDeparture: 3900,
  realtimeDeparture: 3960,
  realtimeState: "UPDATED",
  trip: {
    gtfsId: "SAMPLE:T1",
    directionId: "1",
    tripHeadsign: "North",
    route: { gtfsId: route, shortName: "Red" },
  },
  ...overrides,
});
let sequence = 0;
const read = (body: unknown, stopIds = new Set(["100", "200"])) =>
  fetchOpenTripPlannerArrivals(
    { ...feed, url: `${feed.url}/${++sequence}` },
    { stopIds, now: () => now, fetch: (async () => Response.json(body)) as typeof fetch },
  );
const board = (...rows: unknown[]) => ({
  data: { stops: [{ gtfsId: "SAMPLE:100", stoptimesWithoutPatterns: rows }, null] },
});

describe("OpenTripPlanner departures", () => {
  it("reads live, added and scheduled calls with static ids", async () => {
    const { arrivals, partial } = await read(
      board(
        row(),
        row({ realtimeState: "ADDED" }),
        row({ realtime: false, realtimeState: "SCHEDULED", realtimeDeparture: 0 }),
      ),
    );
    expect(arrivals[0]).toMatchObject({
      routeId: "10",
      stopId: "100",
      directionId: 1,
      headsign: "North",
      predictedTime: (serviceDay + 3960) * 1000,
      delaySeconds: 60,
      isRealtime: true,
    });
    expect(arrivals[1].scheduleRelationship).toBe("ADDED");
    expect(arrivals[2]).toMatchObject({
      predictedTime: (serviceDay + 3900) * 1000,
      delaySeconds: 0,
      isRealtime: false,
    });
    expect(partial).toBe(true);
  });

  it("drops departed calls and routes the feed does not declare", async () => {
    const { arrivals } = await read(
      board(row({ realtimeDeparture: 3000 }), row({}, "SAMPLE:99")),
    );
    expect(arrivals).toEqual([]);
  });

  it("can name routes by their short name", async () => {
    const { arrivals } = await fetchOpenTripPlannerArrivals(
      { ...feed, url: `${feed.url}/short`, routeIdField: "short_name", routeIds: ["RED"] },
      {
        stopIds: new Set(["100"]),
        now: () => now,
        fetch: (async () => Response.json(board(row()))) as typeof fetch,
      },
    );
    expect(arrivals[0].routeId).toBe("RED");
  });

  it("fails rather than showing an empty board for an unanswered request", async () => {
    await expect(read({ data: { stops: [null, null] } })).rejects.toThrow();
    await expect(read({ ...board(), errors: [{ message: "resolver" }] })).rejects.toThrow();
    await expect(read({ data: {} })).rejects.toThrow();
  });
});
