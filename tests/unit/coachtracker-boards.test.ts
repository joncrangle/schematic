import { expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { fetchCoachTrackerArrivals } from "~/infrastructure/realtime/coachTracker/coachTrackerSource";

const now = Date.parse("2027-01-11T12:00:00-08:00");
const minutes = (count: number) => now / 1000 + count * 60;
let reads = 0;

function readStops(board: (stopId: string) => unknown) {
  const call = { routeId: "MAIN", stopSequence: 4, first: false, boardable: true };
  return fetchCoachTrackerArrivals(
    {
      kind: "coachtracker_boards",
      format: "json",
      // Replies are cached by URL, so each read asks its own tracker.
      url: `https://tracker-${++reads}.test/api`,
      auth: { type: "query_param", parameterName: "api_key", secretName: "FEED_SAMPLE_KEY" },
      routeMap: { "801": "MAIN", "802": "MAIN" },
      stops: {
        MarketSB: { id: "1208", routes: ["801"] },
        MarketNB: { id: "1208", routes: ["802"] },
      },
    },
    {
      agencyId: "sample",
      now: () => now,
      stopIds: new Set(["MarketSB", "MarketNB", "Unmapped"]),
      getSecret: () => "sample",
      fetch: async (input) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        expect(url.searchParams.get("api_key")).toBe("sample");
        return Response.json(board(url.pathname.split("/")[3]!));
      },
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        callsAt: () =>
          Effect.succeed([
            { ...call, stopId: "MarketSB", tripId: "South_1", time: minutes(10) * 1000 },
            { ...call, stopId: "MarketNB", tripId: "North_1", time: minutes(20) * 1000 },
          ]),
      }) as unknown as ScheduledStopLookup,
      getSourceAgencyScope: () =>
        Effect.succeed({ routeIds: new Set(["MAIN"]), stopIds: new Set<string>() }),
    },
  );
}

const row = (
  id: string,
  route: string,
  scheduled: number,
  estimated: number | null,
  tracking: Record<string, boolean> = {},
) => ({
  trip: { id, route_id: route, arrival_location_name: "Omak, WA" },
  stop: {
    scheduled_departure_time_unix: minutes(scheduled),
    estimated_departure_time_unix: estimated === null ? null : minutes(estimated),
    live_departure_time_unix: null,
  },
  tracking: { is_cancelled: false, is_stationary: true, ...tracking },
});
const board = (id: string, ...rows: unknown[]) => ({
  code: 0,
  stops: [{ metadata: { id }, chronological_departures: rows }],
});

it("lists only coaches with an estimate still ahead, each on its own side of the road", async () => {
  const { arrivals, partial } = await readStops((stopId) =>
    board(
      stopId,
      row("south", "801", 10, 14),
      row("north", "802", 20, 20),
      row("extra", "802", 40, 45),
      row("untracked", "801", 30, null),
      row("left", "801", -20, -5),
      row("cancelled", "801", 30, 30, { is_cancelled: true }),
      row("cut short", "801", 30, 30, { is_curtailed: true }),
      row("no coach", "801", 30, 30, { has_no_vehicle: true }),
      row("another line", "741", 5, 6),
    ),
  );
  expect(partial).toBe(false);
  expect(arrivals).toHaveLength(3);
  expect(arrivals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ stopId: "MarketSB", tripId: "South_1", delaySeconds: 240 }),
      expect.objectContaining({ stopId: "MarketNB", tripId: "North_1", delaySeconds: 0 }),
      // A coach the timetable lacks still shows, named by where it ends.
      expect.objectContaining({ tripId: "coachtracker_boards:extra", headsign: "Omak, WA" }),
    ]),
  );
});

it("fails on a wrong key or another stop's board instead of reading as quiet", async () => {
  const answers = [{ code: 10003, message: "Unauthorised API key" }, board("9999")];
  for (const answer of answers)
    await expect(readStops(() => answer)).rejects.toThrow("unavailable");
  await expect(readStops((stopId) => board(stopId))).resolves.toEqual({
    arrivals: [],
    partial: false,
  });
});
