import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { selectStationTripLookups } from "~/services/stationTripLookups";

// The D1 memo is per isolate, so each case gets its own agency to start cold.
let agencySeq = 0;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const trip = (routeId: string, directionId = 0) => ({ routeId, directionId });
type Trips = Record<string, { routeId: string; directionId: number }>;

function fakes(
  hasTripIdentities: boolean,
  indexed: Trips | "unavailable",
  database: Trips = {},
  terminals: Record<string, string> = {},
) {
  const staticRoutes = vi.fn((ids: readonly string[]) =>
    indexed === "unavailable"
      ? Effect.fail(new Error("unavailable"))
      : Effect.succeed(new Map(ids.flatMap((id) => (indexed[id] ? [[id, indexed[id]!]] : [])))),
  );
  const store = {
    getRoutesForTrips: vi.fn((ids: readonly string[]) =>
      Effect.succeed(new Map(ids.flatMap((id) => (database[id] ? [[id, database[id]!]] : [])))),
    ),
    getDirectionsForTrips: vi.fn((routeId: string, ids: readonly string[]) =>
      Effect.succeed(
        new Map(
          ids.flatMap((id) =>
            database[id]?.routeId === routeId ? [[id, database[id]!.directionId]] : [],
          ),
        ),
      ),
    ),
    getTripTerminals: vi.fn((_routeId: string, ids: readonly string[]) =>
      Effect.succeed(
        new Map(
          ids.flatMap((id) =>
            terminals[id] ? [[id, { stopId: terminals[id]!, stopSequence: 9 }]] : [],
          ),
        ),
      ),
    ),
  };
  const lookups = selectStationTripLookups(
    `agency-${++agencySeq}`,
    { hasTripIdentities, getRoutesForTrips: staticRoutes },
    Effect.succeed(store),
  );
  return { lookups, staticRoutes, store };
}

const lookupFacts =
  (store: ReturnType<typeof fakes>["store"]) =>
  (tripIdsByRoute: ReadonlyMap<string, readonly string[]>) =>
    Effect.forEach(tripIdsByRoute, ([routeId, tripIds]) =>
      Effect.all({
        terminals: store.getTripTerminals(routeId, tripIds),
        directions: store.getDirectionsForTrips(routeId, tripIds),
      }).pipe(Effect.map((facts) => [routeId, facts] as const)),
    ).pipe(
      Effect.map((entries) => new Map(entries)),
      Effect.mapError((error): unknown => error),
    );

describe("trip directions", () => {
  it("skips the database when the index covers every trip, even on other routes", async () => {
    const { lookups, store } = fakes(true, { a: trip("r", 1), b: trip("other") });
    const result = await Effect.runPromise(lookups.getDirectionsForTrips("r", ["a", "b"]));
    expect(Object.fromEntries(result)).toEqual({ a: 1 });
    expect(store.getDirectionsForTrips).not.toHaveBeenCalled();
  });

  it("resolves only the trips missing from the index in the database", async () => {
    const { lookups, store } = fakes(true, { a: trip("r", 1) }, { b: trip("r") });
    const result = await Effect.runPromise(lookups.getDirectionsForTrips("r", ["a", "b"]));
    expect(store.getDirectionsForTrips).toHaveBeenCalledWith("r", ["b"]);
    expect(Object.fromEntries(result)).toEqual({ a: 1, b: 0 });
  });

  it("resolves every trip in the database when the index is unavailable", async () => {
    const { lookups, store } = fakes(true, "unavailable", { a: trip("r", 1) });
    const result = await Effect.runPromise(lookups.getDirectionsForTrips("r", ["a", "b"]));
    expect(store.getDirectionsForTrips).toHaveBeenCalledWith("r", ["a", "b"]);
    expect(Object.fromEntries(result)).toEqual({ a: 1 });
  });
});

describe("index-only trip routes", () => {
  it.each([true, false])("never reads the database (index deployed: %s)", async (deployed) => {
    const { lookups, store } = fakes(deployed, { a: trip("r", 1) }, { b: trip("r") });
    const result = await Effect.runPromise(
      lookups.getRoutesForTrips(["a", "b"], { indexedOnly: true }),
    );
    expect([...result.keys()]).toEqual(deployed ? ["a"] : []);
    expect(store.getRoutesForTrips).not.toHaveBeenCalled();
  });
});

describe("trip directions from terminal rows", () => {
  const lookupsWithTerminal = (indexedTrip: ReturnType<typeof trip> | undefined) => {
    const { store, staticRoutes } = fakes(true, indexedTrip ? { a: indexedTrip } : {});
    store.getTripTerminals.mockImplementation((_routeId, ids) =>
      Effect.succeed(
        new Map(ids.map((id) => [id, { stopId: "end", stopSequence: 9, directionId: 0 }])),
      ),
    );
    const lookups = selectStationTripLookups(
      `agency-${++agencySeq}`,
      { hasTripIdentities: true, getRoutesForTrips: staticRoutes },
      Effect.succeed(store),
    );
    return { lookups, store, staticRoutes };
  };

  it("prefers the database when the index has another route", async () => {
    const indexedTrip = trip("other", 1);

    const { lookups, store, staticRoutes } = lookupsWithTerminal(indexedTrip);

    await Effect.runPromise(lookups.getTripTerminals("r", ["a"]));
    const directions = await Effect.runPromise(lookups.getDirectionsForTrips("r", ["a"]));

    expect(directions).toEqual(new Map([["a", 0]]));
    expect(store.getDirectionsForTrips).not.toHaveBeenCalled();
    expect(staticRoutes).not.toHaveBeenCalled();
  });
});

describe("batched route trip facts", () => {
  const requested = new Map([
    ["r", ["a", "missing"]],
    ["s", ["b"]],
  ]);

  it("loads all routes together and answers repeat polls from memory", async () => {
    const { store } = fakes(
      false,
      {},
      { a: trip("r", 1), b: trip("s") },
      { a: "end-a", b: "end-b" },
    );
    const getTripFactsForRoutes = vi.fn(lookupFacts(store));
    const batched = selectStationTripLookups(
      `agency-${++agencySeq}`,
      { hasTripIdentities: false, getRoutesForTrips: () => Effect.succeed(new Map()) },
      Effect.succeed({ ...store, getTripFactsForRoutes }),
    );

    const first = await Effect.runPromise(batched.getTripFactsForRoutes(requested));
    const repeat = await Effect.runPromise(batched.getTripFactsForRoutes(requested));

    expect(getTripFactsForRoutes).toHaveBeenCalledTimes(1);
    expect(repeat).toEqual(first);
    expect(first.get("r")?.directions).toEqual(new Map([["a", 1]]));
    expect(first.get("s")?.terminals.get("b")?.stopId).toBe("end-b");
  });

  it("warms per-route lookups together only when that takes fewer queries", async () => {
    const { store } = fakes(false, {}, { a: trip("r"), b: trip("s"), c: trip("t") }, { a: "end" });
    const getTripFactsForRoutes = vi.fn(lookupFacts(store));
    const lookups = selectStationTripLookups(
      `agency-${++agencySeq}`,
      { hasTripIdentities: false, getRoutesForTrips: () => Effect.succeed(new Map()) },
      Effect.succeed({ ...store, getTripFactsForRoutes }),
    );
    const two = new Map([
      ["r", ["a"]],
      ["s", ["b"]],
    ]);

    await Effect.runPromise(lookups.warmTripFacts(two));
    expect(getTripFactsForRoutes).not.toHaveBeenCalled();

    await Effect.runPromise(lookups.warmTripFacts(new Map([...two, ["t", ["c"]]])));
    store.getTripTerminals.mockClear();
    const terminals = await Effect.runPromise(lookups.getTripTerminals("r", ["a"]));
    expect(getTripFactsForRoutes).toHaveBeenCalledTimes(1);
    expect(terminals.get("a")?.stopId).toBe("end");
    expect(store.getTripTerminals).not.toHaveBeenCalled();
  });

  it("uses database facts instead of a static index entry from another feed version", async () => {
    const { store, staticRoutes } = fakes(true, { a: trip("other", 1) }, { a: trip("r", 0) });
    const batched = selectStationTripLookups(
      `agency-${++agencySeq}`,
      { hasTripIdentities: true, getRoutesForTrips: staticRoutes },
      Effect.succeed(store),
    );

    const facts = await Effect.runPromise(batched.getTripFactsForRoutes(new Map([["r", ["a"]]])));

    expect(facts.get("r")?.directions).toEqual(new Map([["a", 0]]));
    expect(staticRoutes).not.toHaveBeenCalled();
  });

  it("does not remember a failed database read", async () => {
    const { store } = fakes(false, {});
    const getTripFactsForRoutes = vi
      .fn(lookupFacts(store))
      .mockImplementationOnce(() => Effect.fail(new Error("down")));
    const batched = selectStationTripLookups(
      `agency-${++agencySeq}`,
      { hasTripIdentities: false, getRoutesForTrips: () => Effect.succeed(new Map()) },
      Effect.succeed({ ...store, getTripFactsForRoutes }),
    );

    await expect(Effect.runPromise(batched.getTripFactsForRoutes(requested))).rejects.toThrow(
      "down",
    );
    await Effect.runPromise(batched.getTripFactsForRoutes(requested));

    expect(getTripFactsForRoutes).toHaveBeenCalledTimes(2);
  });
});

describe("trip terminals", () => {
  it("refetches after the memo expires", async () => {
    vi.useFakeTimers();
    const { lookups, store } = fakes(true, {}, {}, { a: "end" });
    await Effect.runPromise(lookups.getTripTerminals("r", ["a"]));
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);
    await Effect.runPromise(lookups.getTripTerminals("r", ["a"]));
    expect(store.getTripTerminals).toHaveBeenCalledTimes(2);
  });
});
