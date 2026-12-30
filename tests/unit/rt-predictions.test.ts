import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import { fetchRtPredictions } from "~/infrastructure/realtime/rtPredictions/rtPredictionsSource";
import { normalizeRtServiceAlerts } from "~/infrastructure/realtime/rtPredictions/rtServiceAlerts";
import contract from "../fixtures/rt-service-alerts/contract.json";

const now = Date.parse("2027-01-11T12:00:00-05:00");
const scheduled = (minute: number) => now + minute * 60_000;
let reads = 0;

async function readBoards(
  stopIds: string[],
  answer: (stopId: string) => Response,
  stopIdsByRoute?: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const asked: string[] = [];
  const call = { stopId: "A", routeId: "r5", stopSequence: 4, first: false, boardable: true };
  const result = await fetchRtPredictions(
    {
      kind: "rt_predictions",
      format: "json",
      // Replies are cached by URL, so each read asks its own operator.
      url: `https://predictions-${++reads}.test`,
      auth: { type: "query_param", parameterName: "key", secretName: "FEED_SAMPLE_KEY" },
      timeZone: "America/New_York",
    },
    {
      agencyId: "sample",
      now: () => now,
      stopIds: new Set(stopIds),
      ...(stopIdsByRoute ? { stopIdsByRoute } : {}),
      getSecret: () => "hidden-key",
      fetch: async (input) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        expect(url.searchParams.get("key")).toBe("hidden-key");
        asked.push(url.searchParams.get("stopid")!);
        return answer(url.searchParams.get("stopid")!);
      },
      getScheduledStopTimes: Object.assign(() => Effect.succeed(new Map()), {
        callsAt: (_routeIds: readonly string[], wanted: ReadonlySet<string>) =>
          Effect.succeed([
            { ...call, tripId: "101", time: scheduled(7) },
            { ...call, tripId: "102", time: scheduled(20) },
            { ...call, stopId: "Drop", tripId: "101", time: scheduled(9), boardable: false },
            { ...call, stopId: "Later", tripId: "104", time: scheduled(300) },
            { ...call, stopId: "Overdue", tripId: "106", time: scheduled(-150) },
            ...[...wanted]
              .filter((stopId) => /^[GZ]/.test(stopId))
              .map((stopId) => ({
                ...call,
                stopId,
                routeId: stopId === "Z" ? "r6" : "r5",
                tripId: "105",
                time: scheduled(30),
              })),
          ]),
      }) as unknown as ScheduledStopLookup,
      getSourceAgencyScope: () =>
        Effect.succeed({
          routeIds: new Set(["r5", "r6"]),
          stopIds: new Set<string>(),
          routesByShortName: new Map([["5", ["r5"]]]),
        }),
    },
  );
  return { ...result, asked };
}

const row = (StopId: string, ExternalTripId: string, VehicleId: number, minute: number) => ({
  StopId,
  VehicleId,
  RouteId: 5,
  ETA: `1/11/2027 12:${String(minute).padStart(2, "0")}:00 PM`,
  DestinationSign: "Elm Loop",
  ExternalTripId,
});

it("joins static trips, and marks a time live only with a bus assigned", async () => {
  const { arrivals, partial, asked } = await readBoards(
    ["A", "Drop", "Later", "Overdue"],
    (stopId) =>
      Response.json(
        stopId === "A"
          ? [
              row("A", "101", 900, 10),
              row("A", "102", 0, 20),
              { ...row("A", "103", 901, 5), RouteId: 6 },
            ]
          : [row(stopId, "106", 902, 5)],
      ),
  );
  // The boards are read together, so either can ask for its timetable first.
  expect([...asked].sort()).toEqual(["A", "Overdue"]);
  // The third row names a route the timetable lacks.
  expect(partial).toBe(true);
  expect(arrivals).toEqual([
    expect.objectContaining({ tripId: "101", delaySeconds: 180, isRealtime: true }),
    expect.objectContaining({ tripId: "102", isRealtime: false, isTimetabled: true }),
    expect.objectContaining({ tripId: "106", delaySeconds: 155 * 60, isRealtime: true }),
  ]);
});

it("caps a large terminal, and keeps the key out of a failure", async () => {
  const gates = Array.from({ length: 30 }, (_, index) => `G${index}`);
  // The second route has departures only at the stop that sorts last by ID.
  const near = new Map([
    ["r5", new Set(gates)],
    ["r6", new Set(["G9", "Z"])],
  ]);
  const { asked, partial } = await readBoards([...gates, "Z"], () => Response.json([]), near);
  expect([asked.length, asked.includes("Z"), partial]).toEqual([28, true, true]);
  const failure = await readBoards(
    gates,
    () => new Response("?key=hidden-key", { status: 404 }),
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  const described: string[] = [];
  for (let cause = failure; cause instanceof Error; cause = cause.cause)
    described.push(cause.message, JSON.stringify(cause));
  expect(described.length).toBeGreaterThan(0);
  expect(described.join("\n")).not.toContain("hidden-key");
});

it("reads service alerts as the daemon does", () => {
  for (const { input, output } of contract) expect(normalizeRtServiceAlerts(input)).toEqual(output);
  expect(() => normalizeRtServiceAlerts([{ Title: "" }])).toThrow("Unreadable");
});
