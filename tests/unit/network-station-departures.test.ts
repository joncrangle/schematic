import { describe, expect, it, vi } from "vitest";
import {
  decodeMappedStationDepartures,
  fetchMappedStationDepartures,
} from "~/infrastructure/realtime/mappedStationDepartures";
import type { StationDeparturesResponseMapping } from "~/agencies/types";

const now = Date.parse("2026-01-10T12:00:00Z");
const mapping: StationDeparturesResponseMapping = {
  networkStations: {
    path: "stations",
    idField: "code",
    groupsField: "groups",
    stopCodes: { platformA: "CENTRAL", platformB: "CENTRAL", other: "OTHER" },
  },
  routesPath: "$",
  routeIdField: "color",
  departuresField: "calls",
  timeField: "seconds",
  timeFormat: "countdown-seconds",
  updatedAtField: "observed",
  maxAgeSeconds: 120,
  routeAliases: { blue: "R", "blue,orange": "V" },
  directionField: "bound",
  directionAliases: { outward: 0, inward: 1 },
  headsignField: "destination",
};
const body = {
  stations: [
    {
      code: "CENTRAL",
      groups: [
        {
          bound: "outward",
          calls: [
            {
              color: "blue",
              seconds: "90",
              observed: "2026-01-10T12:00:00Z",
              destination: "Airport",
            },
          ],
        },
      ],
    },
    { code: "OTHER", groups: [] },
  ],
};
describe("network station countdowns", () => {
  it("joins declared platforms and preserves source timing, route and direction", () => {
    const result = decodeMappedStationDepartures(body, "platformA", mapping, undefined, now);
    expect(result).toMatchObject([
      {
        stopId: "platformA",
        routeId: "R",
        directionId: 0,
        directionAuthoritative: true,
        predictedTime: now + 90_000,
        isRealtime: true,
        headsign: "Airport",
      },
    ]);
    expect(
      decodeMappedStationDepartures(body, "platformB", mapping, undefined, now)[0]?.tripId,
    ).toBe(result[0]?.tripId);
  });
  it("rejects invalid countdown ", () => {
    const invalid = structuredClone(body);
    invalid.stations[0].groups[0].calls[0].seconds = "";
    expect(() =>
      decodeMappedStationDepartures(invalid, "platformA", mapping, undefined, now),
    ).toThrow();
  });

  it("accepts a recognized empty station and rejects missing identities", () => {
    expect(decodeMappedStationDepartures(body, "other", mapping, undefined, now)).toEqual([]);
    expect(() => decodeMappedStationDepartures(body, "absent", mapping, undefined, now)).toThrow();
    expect(() =>
      decodeMappedStationDepartures({ stations: [] }, "platformA", mapping, undefined, now),
    ).toThrow();
  });
});

describe("a board that publishes clock times without a date", () => {
  it("places them near the read and skips a call with an empty bus number", () => {
    const at = Date.parse("2026-01-10T23:30:00-05:00");
    const arrivals = decodeMappedStationDepartures(
      [
        { route: "R", at: "12:05 am", bus: "942" },
        { route: "R", at: "12:20 am", bus: "" },
      ],
      "stop",
      {
        routesPath: "$",
        routeIdField: "route",
        departuresField: "$",
        timeField: "at",
        timeFormat: "clock-12h",
        timeZone: "America/New_York",
        realtimePresenceField: "bus",
      },
      undefined,
      at,
    );
    expect(arrivals).toMatchObject([{ predictedTime: at + 35 * 60_000, isRealtime: true }]);
  });
});

describe("a board that publishes epoch seconds", () => {
  it("reads predicted and scheduled times and skips a timetable row", () => {
    const at = Date.parse("2026-01-10T12:00:00Z");
    const seconds = at / 1000;
    const arrivals = decodeMappedStationDepartures(
      [
        { route: "R", predicted: seconds + 300, scheduled: seconds + 240 },
        { route: "R", predicted: null, scheduled: seconds + 900 },
      ],
      "stop",
      {
        routesPath: "$",
        routeIdField: "route",
        departuresField: "$",
        timeField: "predicted",
        scheduledTimeField: "scheduled",
        timeFormat: "epoch-seconds",
        realtimePresenceField: "predicted",
      },
      undefined,
      at,
    );
    expect(arrivals).toMatchObject([{ predictedTime: at + 300_000, delaySeconds: 60 }]);
  });
});

describe("a board that is the only departure source", () => {
  it("keeps timetable calls, marks the predicted one live and drops a canceled one", () => {
    const at = Date.parse("2026-01-10T12:00:00Z");
    const seconds = at / 1000;
    const arrivals = decodeMappedStationDepartures(
      [
        { route: "R", predicted: seconds + 300, scheduled: seconds + 240, status: "late" },
        { route: "R", predicted: null, scheduled: seconds + 900, status: "scheduled" },
        { route: "R", predicted: null, scheduled: seconds + 1200, status: "canceled" },
      ],
      "stop",
      {
        routesPath: "$",
        routeIdField: "route",
        departuresField: "$",
        timeField: "predicted",
        scheduledTimeField: "scheduled",
        timeFormat: "epoch-seconds",
        realtimeMarkerField: "predicted",
        cancelledField: "status",
      },
      undefined,
      at,
    );
    expect(arrivals).toMatchObject([
      { predictedTime: at + 300_000, isRealtime: true },
      { predictedTime: at + 900_000, isRealtime: false },
    ]);
  });
});

describe("a board that needs its public page's token", () => {
  const row = { day: "2026-01-10T00:00:00", at: "12:05 pm", train: "P1", live: true };
  /** Answers only to the newest token, as the page's own server does. */
  const board = () => {
    const seen = { token: 0, reads: 0 };
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/token")) {
        seen.token += 1;
        return Response.json({ value: `t${seen.token}` });
      }
      seen.reads += 1;
      return new Headers(init?.headers).get("X-Page") === `t${seen.token}`
        ? Response.json([{ code: "CENTRAL", groups: [{ bound: "outward", calls: [row] }] }])
        : Response.json({ code: "rest_forbidden" }, { status: 401 });
    }) as typeof fetch;
    return { seen, fetcher };
  };
  const read = (fetcher: typeof fetch, at: number) =>
    fetchMappedStationDepartures(
      { agencyId: "sample", fetch: fetcher, now: () => at },
      {
        kind: "station_departures",
        format: "json",
        url: "https://board.test/feed",
        pageToken: { url: "https://board.test/token", field: "value", headerName: "X-Page" },
        responseMapping: {
          networkStations: { ...mapping.networkStations!, path: "$" },
          routesPath: "$",
          routeIdField: "bound",
          routeAliases: { outward: "R" },
          departuresField: "calls",
          timeField: "at",
          dateField: "day",
          timeFormat: "clock-12h",
          timeZone: "America/New_York",
          directionField: "bound",
          directionAliases: { outward: 0 },
          tripIdField: "train",
          realtimeField: "live",
        },
      },
      "platformA",
    );

  it("keeps the token between reads and asks again once it stops working", async () => {
    const { seen, fetcher } = board();
    expect(await read(fetcher, now)).toMatchObject([
      {
        routeId: "R",
        tripId: "P1",
        isRealtime: true,
        predictedTime: now + 5 * 3_600_000 + 300_000,
      },
    ]);
    await read(fetcher, now + 60_000);
    expect(seen).toEqual({ token: 1, reads: 2 });

    seen.token += 1;
    expect(await read(fetcher, now + 120_000)).toHaveLength(1);
    expect(seen).toEqual({ token: 3, reads: 4 });
  });
});

it("waits once for a host that answers no stop, then asks again after half a minute", async () => {
  vi.useFakeTimers();
  try {
    const upstream = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
        ),
    );
    const read = (stopId: string) =>
      fetchMappedStationDepartures(
        { agencyId: "sample", fetch: upstream as unknown as typeof fetch, now: () => Date.now() },
        {
          kind: "station_departures",
          format: "json",
          url: "https://silent.test/stop?id={stopId}",
          responseMapping: {
            routesPath: "$",
            routeIdField: "route",
            departuresField: "$",
            timeField: "at",
          },
        },
        stopId,
      );
    const first = expect(read("one")).rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await first;
    await expect(read("two")).rejects.toThrow("did not answer");
    expect(upstream).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    const later = expect(read("three")).rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(8_000);
    await later;
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

describe("a board past its live window", () => {
  const minutes = (count: number) => now + count * 60_000;
  const board: StationDeparturesResponseMapping = {
    routesPath: "rows",
    routeIdField: "route",
    departuresField: "$",
    timeField: "predicted",
    scheduledTimeField: "scheduled",
    timeFormat: "epoch-seconds",
    realtimeMarkerField: "predicted",
  };
  const row = (predicted: number | null, scheduled: number) => ({
    route: "A",
    predicted: predicted === null ? null : minutes(predicted) / 1000,
    scheduled: minutes(scheduled) / 1000,
  });

  it("dashes every row past it and keeps a late bus live", () => {
    const rows = [row(20, 20), row(200, 180), row(130, -10), row(null, 1500)];
    expect(
      decodeMappedStationDepartures({ rows }, "s", board, undefined, now, undefined, 90).map(
        (a) => [a.predictedTime, a.isRealtime, a.isTimetabled, a.listedDeparture],
      ),
    ).toEqual([
      [minutes(20), true, undefined, undefined],
      [minutes(180), false, true, true],
      [minutes(130), true, undefined, undefined],
      [minutes(1500), false, true, true],
    ]);
  });

  it("dashes a row the board states as scheduled, whatever its lead", () => {
    const rows = [row(20, 20), row(null, 30)];
    const declared = { ...board, unmarkedIsScheduled: true as const };
    expect(
      decodeMappedStationDepartures({ rows }, "s", declared, undefined, now).map((a) => [
        a.predictedTime,
        a.isRealtime,
        a.isTimetabled,
        a.listedDeparture,
      ]),
    ).toEqual([
      [minutes(20), true, undefined, undefined],
      [minutes(30), false, true, true],
    ]);
  });

  it("leaves a row the board states a delay for, marker or not", () => {
    const septa: StationDeparturesResponseMapping = {
      ...board,
      realtimeMarkerField: "next_station",
      unmarkedIsScheduled: true,
      delayStatus: { field: "status", cancelledMinutes: 999 },
    };
    const rows = [
      { ...row(30, 30), status: "On Time" },
      { ...row(30, 30), status: "4 min" },
    ];
    expect(
      decodeMappedStationDepartures({ rows }, "s", septa, undefined, now).map((a) => [
        a.predictedTime,
        a.isTimetabled,
        a.livenessUnknown,
      ]),
    ).toEqual([
      [minutes(30), true, undefined],
      [minutes(34), undefined, true],
    ]);
  });
});
