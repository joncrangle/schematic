import {
  blockTripKey,
  type BlockRunPair,
  type BlockTrip,
  type BlockTripRequest,
  type RouteTerminal,
  type TripTerminal,
  type TripRoute,
} from "~/domain/surface/boarding";
import { dateId, serviceRunsOn, type ServiceCalendar } from "../../gtfs/schedules/artifacts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { D1DatabaseBinding } from "../RuntimeBindings";
import type { RouteInterpretationConfig, SchematicStationIndexEntry } from "~/agencies/types";
import { bboxFor, clampProximityRadius } from "~/domain/proximity";
import {
  buildDirectionLabels,
  isCircuitPattern,
  getRouteDirectionsForRoute,
  type GeneratedDirectionLabel,
} from "~/domain/surface/direction";
import type { RouteDetails, SurfaceRoute, SurfaceStop } from "~/domain/surface/types";
import type { RouteTopology, StaticSnapshot } from "~/domain/surface/topologySource";
import {
  compareRouteShortNames,
  mapRowToRoute,
  mapRowToStop,
  type SqliteRouteRow,
  type SqliteShapeRow,
  type SqliteStopRow,
} from "../surfaceRowMappers";
import { ensureSurfaceSchema } from "./schema";

/** `serviceRunsOn` for one date, as a condition on a block row's `calendar`. */
const RUNS_ON_SQL = `CASE json_extract(r.calendar, ?) WHEN 1 THEN 1 WHEN 2 THEN 0
  ELSE json_extract(r.calendar, '$.start') <= ? AND json_extract(r.calendar, '$.end') >= ?
    AND substr(json_extract(r.calendar, '$.days'), ?, 1) = '1' END`;
const runsOnParams = (date: Date): readonly (string | number)[] => {
  const id = dateId(date);
  return [`$.exceptions."${id}"`, id, id, ((date.getUTCDay() + 6) % 7) + 1];
};

/**
 * Surface store shared D1 read path.
 *
 * Single home for every cached SQL read the D1 adapter and the topology
 * reader used to duplicate: nearby candidates, cached route details, route
 * rows, stops-for-routes / stops-by-ids, and full snapshot materialization.
 * SQL, ordering (CAST numeric-aware, stop_sequence ASC, input-order restore,
 * json_each membership), and bbox threading are verbatim from the two
 * mirrors so D1-vs-memory equivalence holds by construction.
 *
 * Label authority is C1 Direction: every directionLabel derives from
 * `buildDirectionLabels` (headsign parse + canonical fallback). The
 * per-row `resolveDirectionLabel` fallback (canonical literal only, compass
 * words lost) is gone, topology assembles one details map per route before
 * labeling so both directions resolve from the same facts.
 */

export interface RouteTopologyBundle {
  readonly route: Option.Option<SurfaceRoute>;
  readonly directionIds: readonly number[];
  readonly details: ReadonlyMap<number, Option.Option<RouteDetails>>;
}

export interface D1ReadsOptions {
  readonly agencyId?: string;
  readonly stationIndex?: readonly SchematicStationIndexEntry[];
  readonly routeInterpretation?: RouteInterpretationConfig;
}

/** Correlated to an `ends` row: one primary-key seek for each end of its direction's pattern. */
const PATTERN_ENDS = [
  ["first", "ASC"],
  ["last", "DESC"],
]
  .map(
    ([end, order]) => `(SELECT rs.stop_id FROM route_stops rs
      WHERE rs.agency_id = ends.agency_id AND rs.route_id = ends.route_id
        AND rs.direction_id = ends.direction_id
      ORDER BY rs.stop_sequence ${order} LIMIT 1) AS pattern_${end}_stop_id`,
  )
  .join(", ");

const ROUTE_SHORT_NAME = `(SELECT q.short_name FROM routes q
    WHERE q.agency_id = ends.agency_id AND q.id = ends.route_id) AS route_short_name`;

/** Ends in `ends` that a direction's canonical pattern reaches as its last call and at no other. */
const ONLY_CALLS = `only_calls AS MATERIALIZED (
    SELECT e.route_id, e.direction_id, e.terminal_stop_id, e.terminal_stop_sequence
    FROM (SELECT DISTINCT agency_id, route_id, direction_id, terminal_stop_id,
        terminal_stop_sequence FROM ends) e
    WHERE e.terminal_stop_sequence = (SELECT rs.stop_sequence FROM route_stops rs
        WHERE rs.agency_id = e.agency_id AND rs.route_id = e.route_id
          AND rs.direction_id = e.direction_id
        ORDER BY rs.stop_sequence DESC LIMIT 1)
      -- The unary + reads one stop's calls instead of the whole pattern's.
      AND (SELECT COUNT(*) = 1 AND MAX(rs.stop_sequence) = e.terminal_stop_sequence
        FROM route_stops rs
        WHERE rs.agency_id = e.agency_id AND rs.stop_id = e.terminal_stop_id
          AND +rs.route_id = e.route_id AND +rs.direction_id = e.direction_id))`;

/** Above this many trips, unpacking each stored ID list once is quicker than searching it per trip. */
const MAX_SEARCHED_TRIPS = 100;

const WANTED_TRIPS = `wanted AS MATERIALIZED (SELECT json_extract(value, '$[0]') AS route_id,
    json_extract(value, '$[1]') AS trip_id, json_extract(value, '$[2]') AS stored
  FROM json_each(?))`;

/**
 * Finds trips in tables that store each group's trip IDs as one JSON list. D1 counts every ID it
 * unpacks as a row read, and a GO route can hold 28,000, so a few trips are searched for as the
 * text the seed wrote. Pass `wanted` to `WANTED_TRIPS`; each `tripRows` then binds the agency.
 */
function wantedTrips(tripIdsByRoute: ReadonlyMap<string, readonly string[]>) {
  const trips = [...tripIdsByRoute].flatMap(([routeId, tripIds]) =>
    [...new Set(tripIds)].map((tripId) => [routeId, tripId, JSON.stringify(tripId)]),
  );
  return {
    wanted: JSON.stringify(trips),
    tripRows: (table: string, columns: string) =>
      trips.length <= MAX_SEARCHED_TRIPS
        ? `SELECT r.route_id, w.trip_id, ${columns} FROM wanted w CROSS JOIN ${table} r
          WHERE r.agency_id = ? AND r.route_id = w.route_id AND instr(r.trip_ids, w.stored)`
        : `SELECT r.route_id, j.value AS trip_id, ${columns}
          FROM ${table} r, json_each(r.trip_ids) j
          WHERE r.agency_id = ? AND r.route_id IN (SELECT route_id FROM wanted)
            AND (r.route_id, j.value) IN (SELECT route_id, trip_id FROM wanted)`,
  };
}

/** Higher than `MAX_SEARCHED_TRIPS` because one day's blocks are much shorter lists. */
const MAX_SEARCHED_BLOCK_TRIPS = 500;

const JSON_TEXT = String.raw`"(?:[^"\\]|\\.)*"`;
/** A stored block entry from its trip ID on. A stop or route of the same name doesn't fit. */
const STORED_RUN = new RegExp(
  `^${JSON_TEXT},[01],${JSON_TEXT},${JSON_TEXT}(?:,\\[${JSON_TEXT},${JSON_TEXT},[01],\\d+,${JSON_TEXT}\\])?(?=\\])`,
);
function storedRun(text: string): readonly unknown[] | undefined {
  const run = STORED_RUN.exec(text)?.[0];
  return run === undefined ? undefined : (JSON.parse(`[${run}]`) as unknown[]);
}

interface TripTerminalRow {
  readonly trip_id: string;
  readonly direction_id: number | string;
  readonly terminal_stop_id: string;
  readonly terminal_stop_sequence: number;
  readonly headsign: string | null;
  readonly route_short_name: string | null;
  readonly pattern_first_stop_id: string | null;
  readonly pattern_last_stop_id: string | null;
  readonly is_only_call?: number;
}

function mapRowToTripTerminal(row: TripTerminalRow): TripTerminal {
  return {
    stopId: row.terminal_stop_id,
    stopSequence: Number(row.terminal_stop_sequence),
    directionId: Number(row.direction_id),
    ...(row.headsign ? { headsign: row.headsign } : {}),
    ...(row.route_short_name ? { routeShortName: row.route_short_name } : {}),
    ...(row.pattern_first_stop_id && row.pattern_last_stop_id
      ? { patternEnds: [row.pattern_first_stop_id, row.pattern_last_stop_id] as const }
      : {}),
    ...(row.is_only_call ? { isOnlyCallThere: true as const } : {}),
  };
}

/** Labels for every direction of one route from a single shared facts map. */
export function labelsForRoute(
  shapes: readonly {
    readonly directionId: number;
    readonly headsign: string;
    /** Encoded shape geometry, the second of the three label sources. */
    readonly polyline?: string;
  }[],
  routeShortName?: string,
): Record<
  number,
  { label: string; destination: string; generatedLabel?: GeneratedDirectionLabel }
> {
  return buildDirectionLabels(
    new Map(
      shapes.map(
        (s) => [s.directionId, { shape: { headsign: s.headsign, polyline: s.polyline } }] as const,
      ),
    ),
    routeShortName,
  );
}

function toRouteDetails(
  routeRow: SqliteRouteRow,
  shapeRow: SqliteShapeRow,
  stopRows: readonly SqliteStopRow[],
  stationIndex?: readonly SchematicStationIndexEntry[],
  routeInterpretation?: RouteInterpretationConfig,
): RouteDetails {
  const route = mapRowToRoute(routeRow);
  const stops = stopRows.map((row) => mapRowToStop(row, stationIndex));
  // Shared facts map: cached details resolve through the same
  // shared-map seam the snapshot uses.
  const directionId = Number(shapeRow.direction_id);
  const labels = labelsForRoute(
    [
      {
        directionId,
        headsign: String(shapeRow.headsign ?? ""),
        polyline: shapeRow.polyline,
      },
    ],
    route.shortName,
  );
  const canonicalDirections = getRouteDirectionsForRoute(
    route.routeType,
    route.id,
    routeInterpretation,
  );
  const fallbackLabel =
    canonicalDirections.find((d) => d.directionId === directionId)?.label ??
    canonicalDirections[0].label;
  const directionLabel =
    shapeRow.direction_label && shapeRow.direction_label.trim() !== ""
      ? shapeRow.direction_label.trim()
      : (labels[directionId]?.label ?? fallbackLabel);
  return {
    route,
    shape: {
      id: shapeRow.id,
      routeId: shapeRow.route_id,
      directionId,
      headsign: shapeRow.headsign,
      polyline: shapeRow.polyline,
      minLat: Number(shapeRow.min_lat),
      maxLat: Number(shapeRow.max_lat),
      minLon: Number(shapeRow.min_lon),
      maxLon: Number(shapeRow.max_lon),
      pointCount: shapeRow.point_count,
      directionLabel,
    },
    stops,
  };
}

/** Shared D1 read capabilities consumed by the read policy and the topology reader. */
export function makeD1Reads(db: D1DatabaseBinding, opts?: D1ReadsOptions) {
  const stationIndex = opts?.stationIndex;
  const routeInterpretation = opts?.routeInterpretation;
  const agencyId = opts?.agencyId ?? "ttc";

  const readNearbyCandidates = (lat: number, lon: number, radiusMeters: number) =>
    Effect.tryPromise(async () => {
      await ensureSurfaceSchema(db);
      // Clamp inside the shared read path: the kernel's
      // findNearbyStops is the primary entry and already passes an effective
      // radius, but direct readers must not bypass the 1.5 km ceiling.
      const effectiveRadius = clampProximityRadius(radiusMeters);
      const box = bboxFor(lat, lon, effectiveRadius);

      const agencyFilter = opts?.agencyId ? "AND agency_id = ?" : "";
      const query = `
            SELECT id, code, name, lat, lon, wheelchair, parent_station, routes_json
            FROM stops
            WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? ${agencyFilter}
          `;
      const params = opts?.agencyId
        ? [box.minLat, box.maxLat, box.minLon, box.maxLon, agencyId]
        : [box.minLat, box.maxLat, box.minLon, box.maxLon];
      const stmt = db.prepare(query).bind(...params);
      const res = await stmt.all<SqliteStopRow>();
      return (res.results || []).map((row) => mapRowToStop(row, stationIndex));
    });

  /**
   * Every direction id a route declares, ascending. Callers must enumerate
   * rather than assume 0/1: a feed that publishes no `direction_id` files every
   * trip under 0, and a multi-archive agency can declare a group per direction
   * the operator states rather than per terminal.
   */
  const readRouteDirectionIds = (routeId: string) =>
    Effect.tryPromise(async () => {
      await ensureSurfaceSchema(db);
      const res = await db
        .prepare(
          "SELECT DISTINCT direction_id FROM route_shapes WHERE agency_id = ? AND route_id = ? ORDER BY direction_id ASC",
        )
        .bind(agencyId, routeId)
        .all<{ direction_id: number | string }>();
      return (res.results ?? []).map((row) => Number(row.direction_id));
    });

  /**
   * Map each trip id to the direction group the seeder filed it under.
   *
   * The join that attributes a realtime departure to a group. Static GTFS
   * declares the group per trip and the realtime feed names the trip, so this
   * resolves direction even for feeds that publish no `direction_id` at all.
   * Trips absent from the map are simply not in the table (added trips, or a
   * feed whose ids do not match static) and the caller falls back.
   *
   * One JSON parameter carries every requested ID, so the statement stays under D1's 100 bound
   * parameters however many predictions a stop carries. The route filter is the primary key's
   * leading prefix, so this reads only the asked routes' groups.
   */
  const readDirections = async (tripIdsByRoute: ReadonlyMap<string, readonly string[]>) => {
    const directions = new Map<string, Map<string, number>>();
    if (tripIdsByRoute.size === 0) return directions;
    const { wanted, tripRows } = wantedTrips(tripIdsByRoute);
    const result = await db
      .prepare(`WITH ${WANTED_TRIPS} ${tripRows("route_direction_trips", "r.direction_id")}`)
      .bind(wanted, agencyId)
      .all<{ route_id: string; trip_id: string; direction_id: number | string }>();
    for (const row of result.results ?? []) {
      const route = directions.get(row.route_id) ?? new Map<string, number>();
      directions.set(row.route_id, route.set(row.trip_id, Number(row.direction_id)));
    }
    return directions;
  };

  const readDirectionsForTrips = (routeId: string, tripIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      if (tripIds.length === 0) return new Map<string, number>();
      await ensureSurfaceSchema(db);
      const directions = await readDirections(new Map([[routeId, tripIds]]));
      return directions.get(routeId) ?? new Map<string, number>();
    });

  const readRoutesForTrips = (tripIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      const routes = new Map<string, TripRoute>();
      if (tripIds.length === 0) return routes;
      await ensureSurfaceSchema(db);
      const result = await db
        .prepare(`SELECT j.value AS trip_id, r.route_id, r.direction_id
        FROM route_direction_trips r, json_each(r.trip_ids) j
        WHERE r.agency_id = ? AND j.value IN (SELECT value FROM json_each(?))`)
        .bind(agencyId, JSON.stringify(tripIds))
        .all<{ trip_id: string; route_id: string; direction_id: number }>();
      for (const row of result.results ?? [])
        routes.set(row.trip_id, { routeId: row.route_id, directionId: Number(row.direction_id) });
      return routes;
    });

  const readTripsByBlockStart = (requests: readonly BlockTripRequest[]) =>
    Effect.tryPromise(async () => {
      const trips = new Map<string, BlockTrip>();
      if (requests.length === 0) return trips;
      await ensureSurfaceSchema(db);
      const blockStart = (request: BlockTripRequest) =>
        `${request.blockId}|${request.startSeconds}`;
      const result = await db
        .prepare(`SELECT r.route_id, r.calendar, json_extract(j.value, '$[0]') AS block_start,
          json_extract(j.value, '$[1]') AS trip_id, json_extract(j.value, '$[2]') AS direction_id
        FROM route_trip_blocks r, json_each(r.trips) j
        WHERE r.agency_id = ? AND r.route_id IN (SELECT value FROM json_each(?))
          AND json_extract(j.value, '$[0]') IN (SELECT value FROM json_each(?))`)
        .bind(
          agencyId,
          JSON.stringify([...new Set(requests.map((request) => request.routeId))]),
          JSON.stringify([...new Set(requests.map(blockStart))]),
        )
        .all<{
          route_id: string;
          calendar: string;
          block_start: string;
          trip_id: string;
          direction_id: number | string;
        }>();
      for (const request of requests) {
        const matches = (result.results ?? []).filter(
          (row) =>
            row.route_id === request.routeId &&
            row.block_start === blockStart(request) &&
            serviceRunsOn(
              {
                ...(JSON.parse(row.calendar) as ServiceCalendar),
                ...(request.ignoreCalendarRemovals ? { exceptions: {} } : {}),
              },
              request.serviceDate,
            ),
        );
        if (matches.length === 1)
          trips.set(blockTripKey(request), {
            tripId: matches[0].trip_id,
            directionId: Number(matches[0].direction_id),
          });
      }
      return trips;
    });

  const readBlockRuns = (routeByTrip: ReadonlyMap<string, string>) =>
    Effect.tryPromise(async () => {
      const found = new Map<string, BlockRunPair>();
      if (routeByTrip.size === 0) return found;
      await ensureSurfaceSchema(db);
      const addRun = (routeId: string, startSeconds: number, run: readonly unknown[]) => {
        const [tripId, directionId, firstStopId, lastStopId, next] = run as [
          string,
          number,
          string?,
          string?,
          [string, string, number, number, string]?,
        ];
        if (!firstStopId || !lastStopId) return;
        found.set(tripId, {
          lastStopId,
          own: { tripId, routeId, directionId, startSeconds, firstStopId },
          ...(next && {
            next: {
              tripId: next[0],
              routeId: next[1],
              directionId: next[2],
              startSeconds: next[3],
              firstStopId: next[4],
            },
          }),
        });
      };
      const secondsOf = (blockStart: string) =>
        Number(blockStart.slice(blockStart.lastIndexOf("|") + 1));
      if (routeByTrip.size <= MAX_SEARCHED_BLOCK_TRIPS) {
        // A route filed by date holds months of trips, so only services running about now are read.
        const dates = [-1, 0, 1].map((days) => new Date(Date.now() + days * 86_400_000));
        const searched = await db
          .prepare(`WITH ${WANTED_TRIPS},
          runs AS MATERIALIZED (SELECT route_id, trips FROM route_trip_blocks r
            WHERE r.agency_id = ? AND r.route_id IN (SELECT route_id FROM wanted)
              AND (${dates.map(() => RUNS_ON_SQL).join(" OR ")})),
          hits AS (SELECT w.route_id, w.trip_id, r.trips,
              instr(r.trips, '",' || w.stored || ',') AS at
            FROM wanted w CROSS JOIN runs r WHERE r.route_id = w.route_id AND at > 0)
          SELECT route_id, trip_id, substr(trips, max(1, at - 12), min(12, at - 1)) AS block_start,
            substr(trips, at + 2, 1000) AS run FROM hits`)
          .bind(
            JSON.stringify(
              [...routeByTrip].map(([tripId, routeId]) => [
                routeId,
                tripId,
                JSON.stringify(tripId),
              ]),
            ),
            agencyId,
            ...dates.flatMap(runsOnParams),
          )
          .all<{ route_id: string; trip_id: string; block_start: string; run: string }>();
        for (const row of searched.results ?? []) {
          const run = storedRun(row.run);
          if (run?.[0] === row.trip_id) addRun(row.route_id, secondsOf(row.block_start), run);
        }
      }
      // A trip can run on a day its calendar leaves out.
      const missing = [...routeByTrip].filter(([tripId]) => !found.has(tripId));
      if (missing.length === 0) return found;
      const result = await db
        .prepare(`SELECT r.route_id, j.value AS run
        FROM route_trip_blocks r, json_each(r.trips) j
        WHERE r.agency_id = ? AND r.route_id IN (SELECT value FROM json_each(?))
          AND json_extract(j.value, '$[1]') IN (SELECT value FROM json_each(?))`)
        .bind(
          agencyId,
          JSON.stringify([...new Set(missing.map(([, routeId]) => routeId))]),
          JSON.stringify(missing.map(([tripId]) => tripId)),
        )
        .all<{ route_id: string; run: string }>();
      for (const row of result.results ?? []) {
        const [blockStart, ...run] = JSON.parse(row.run) as [string, ...unknown[]];
        addRun(row.route_id, secondsOf(blockStart), run);
      }
      return found;
    });

  /** The end of each trip, by route. */
  const readTerminals = async (tripIdsByRoute: ReadonlyMap<string, readonly string[]>) => {
    const { wanted, tripRows } = wantedTrips(tripIdsByRoute);
    const terminals = new Map<string, Map<string, TripTerminal>>();
    const result = await db
      .prepare(`WITH ${WANTED_TRIPS},
      ends AS (${tripRows("route_trip_terminals", "r.agency_id, r.direction_id, r.terminal_stop_id, r.terminal_stop_sequence")}),
      signs AS (${tripRows("route_trip_headsigns", "r.headsign")}),
      ${ONLY_CALLS}
      SELECT ends.route_id, ends.trip_id, ends.direction_id, ends.terminal_stop_id,
        ends.terminal_stop_sequence, signs.headsign, ${ROUTE_SHORT_NAME}, ${PATTERN_ENDS},
        (ends.route_id, ends.direction_id, ends.terminal_stop_id, ends.terminal_stop_sequence)
          IN (SELECT * FROM only_calls) AS is_only_call
      FROM ends LEFT JOIN signs
        ON signs.route_id = ends.route_id AND signs.trip_id = ends.trip_id`)
      .bind(wanted, agencyId, agencyId)
      .all<TripTerminalRow & { route_id: string }>();
    for (const row of result.results ?? []) {
      const route = terminals.get(row.route_id) ?? new Map<string, TripTerminal>();
      terminals.set(row.route_id, route.set(row.trip_id, mapRowToTripTerminal(row)));
    }
    return terminals;
  };

  const readTripTerminals = (routeId: string, tripIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      if (tripIds.length === 0) return new Map<string, TripTerminal>();
      await ensureSurfaceSchema(db);
      const terminals = await readTerminals(new Map([[routeId, tripIds]]));
      return terminals.get(routeId) ?? new Map<string, TripTerminal>();
    });

  const readRouteTerminals = (routeIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      const terminals = new Map<string, RouteTerminal>();
      if (routeIds.length === 0) return terminals;
      await ensureSurfaceSchema(db);
      const res = await db
        .prepare(`WITH ends AS (SELECT agency_id, route_id, route_id AS trip_id,
            MIN(direction_id) AS direction_id, MIN(terminal_stop_id) AS terminal_stop_id,
            MAX(terminal_stop_sequence) AS terminal_stop_sequence
          FROM route_trip_terminals
          WHERE agency_id = ? AND route_id IN (SELECT value FROM json_each(?))
          GROUP BY agency_id, route_id
          HAVING COUNT(DISTINCT terminal_stop_id) = 1 AND COUNT(DISTINCT direction_id) = 1)
        SELECT ends.*, ${ROUTE_SHORT_NAME},
          (SELECT CASE WHEN COUNT(DISTINCT h.headsign) = 1
              AND SUM(json_array_length(h.trip_ids)) = (SELECT SUM(json_array_length(t.trip_ids))
                FROM route_trip_terminals t
                WHERE t.agency_id = ends.agency_id AND t.route_id = ends.route_id)
              THEN MIN(h.headsign) END
            FROM route_trip_headsigns h
            WHERE h.agency_id = ends.agency_id AND h.route_id = ends.route_id) AS headsign
        FROM ends`)
        .bind(agencyId, JSON.stringify(routeIds))
        .all<Omit<TripTerminalRow, "pattern_first_stop_id" | "pattern_last_stop_id">>();
      const rows = res.results ?? [];
      if (rows.length === 0) return terminals;
      const patterns = new Map<string, { id: string; lat: number; lon: number }[]>();
      // Only single-direction routes are asked for, so one route is one pattern.
      const calls = await db
        .prepare(`SELECT rs.route_id, s.id, s.lat, s.lon FROM route_stops rs
          JOIN stops s ON s.agency_id = rs.agency_id AND s.id = rs.stop_id
          WHERE rs.agency_id = ? AND rs.route_id IN (SELECT value FROM json_each(?))
          ORDER BY rs.route_id, rs.stop_sequence`)
        .bind(agencyId, JSON.stringify(rows.map((row) => row.trip_id)))
        .all<{ route_id: string; id: string; lat: number; lon: number }>();
      for (const { route_id, id, lat, lon } of calls.results ?? [])
        patterns.set(route_id, [...(patterns.get(route_id) ?? []), { id, lat, lon }]);
      for (const row of rows) {
        const pattern = patterns.get(row.trip_id) ?? [];
        terminals.set(row.trip_id, {
          ...mapRowToTripTerminal({
            ...row,
            pattern_first_stop_id: pattern[0]?.id ?? null,
            pattern_last_stop_id: pattern.at(-1)?.id ?? null,
          }),
          callsAtEnd: pattern.filter(({ id }) => id === row.terminal_stop_id).length,
          isCircuit: isCircuitPattern(pattern),
        });
      }
      return terminals;
    });

  const readTripFactsForRoutes = (tripIdsByRoute: ReadonlyMap<string, readonly string[]>) =>
    Effect.tryPromise(async () => {
      const facts = new Map<
        string,
        { terminals: Map<string, TripTerminal>; directions: Map<string, number> }
      >();
      const wanted = new Map([...tripIdsByRoute].filter(([, tripIds]) => tripIds.length > 0));
      for (const routeId of wanted.keys())
        facts.set(routeId, { terminals: new Map(), directions: new Map() });
      if (facts.size === 0) return facts;
      await ensureSurfaceSchema(db);
      for (const [routeId, terminals] of await readTerminals(wanted)) {
        const directions = facts.get(routeId)?.directions;
        if (directions) facts.set(routeId, { terminals, directions });
      }
      // A trip's end states its direction, so only trips without one need the second read.
      const endless = new Map<string, readonly string[]>();
      for (const [routeId, tripIds] of wanted) {
        const { terminals, directions } = facts.get(routeId)!;
        const missing = tripIds.filter((tripId) => {
          const directionId = terminals.get(tripId)?.directionId;
          if (directionId !== undefined) directions.set(tripId, directionId);
          return directionId === undefined;
        });
        if (missing.length > 0) endless.set(routeId, missing);
      }
      for (const [routeId, found] of await readDirections(endless))
        for (const [tripId, directionId] of found)
          facts.get(routeId)?.directions.set(tripId, directionId);
      return facts;
    });

  const readRouteTopologies = (routeIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      const bundles = new Map<string, RouteTopologyBundle>();
      if (routeIds.length === 0) return bundles;
      await ensureSurfaceSchema(db);
      const routesJson = JSON.stringify(routeIds);
      const [routeRows, shapeRows, stopRows] = await Promise.all([
        db
          .prepare(
            `SELECT id, short_name, long_name, route_type, color, text_color
               FROM routes
              WHERE agency_id = ? AND id IN (SELECT value FROM json_each(?))`,
          )
          .bind(agencyId, routesJson)
          .all<SqliteRouteRow>(),
        db
          .prepare(
            `SELECT id, route_id, direction_id, headsign, polyline, min_lat, max_lat, min_lon,
                    max_lon, point_count, direction_label
               FROM (
                 SELECT *, ROW_NUMBER() OVER (
                   PARTITION BY route_id, direction_id
                   ORDER BY CASE WHEN id = route_id || '_' || direction_id || '_canonical'
                     THEN 0 ELSE 1 END, id ASC
                 ) AS shape_rank
                 FROM route_shapes
                 WHERE agency_id = ? AND route_id IN (SELECT value FROM json_each(?))
               )
              WHERE shape_rank = 1
              ORDER BY route_id, direction_id ASC`,
          )
          .bind(agencyId, routesJson)
          .all<SqliteShapeRow>(),
        db
          .prepare(
            `SELECT rs.route_id AS route_id, rs.direction_id AS direction_id, s.id, s.code, s.name,
                    s.lat, s.lon, s.wheelchair, s.parent_station, s.routes_json
               FROM route_stops rs
               JOIN stops s ON rs.agency_id = s.agency_id AND rs.stop_id = s.id
              WHERE rs.agency_id = ? AND rs.route_id IN (SELECT value FROM json_each(?))
              ORDER BY rs.route_id, rs.direction_id, rs.stop_sequence ASC`,
          )
          .bind(agencyId, routesJson)
          .all<SqliteStopRow & { route_id: string; direction_id: number | string }>(),
      ]);

      const routeRowById = new Map((routeRows.results ?? []).map((row) => [row.id, row]));
      const stopsByDirection = new Map<string, SqliteStopRow[]>();
      for (const row of stopRows.results ?? []) {
        const key = JSON.stringify([row.route_id, Number(row.direction_id)]);
        const rows = stopsByDirection.get(key);
        if (rows) rows.push(row);
        else stopsByDirection.set(key, [row]);
      }
      const shapesByRoute = new Map<string, SqliteShapeRow[]>();
      for (const row of shapeRows.results ?? []) {
        const rows = shapesByRoute.get(row.route_id);
        if (rows) rows.push(row);
        else shapesByRoute.set(row.route_id, [row]);
      }

      for (const routeId of routeIds) {
        const routeRow = routeRowById.get(routeId);
        const shapes = shapesByRoute.get(routeId) ?? [];
        const details = new Map<number, Option.Option<RouteDetails>>();
        for (const shape of shapes) {
          const directionId = Number(shape.direction_id);
          details.set(
            directionId,
            routeRow
              ? Option.some(
                  toRouteDetails(
                    routeRow,
                    shape,
                    stopsByDirection.get(JSON.stringify([routeId, directionId])) ?? [],
                    stationIndex,
                    routeInterpretation,
                  ),
                )
              : Option.none(),
          );
        }
        bundles.set(routeId, {
          route: routeRow ? Option.some(mapRowToRoute(routeRow)) : Option.none(),
          directionIds: shapes.map((shape) => Number(shape.direction_id)),
          details,
        });
      }
      return bundles;
    });

  const readCachedRouteDetails = (routeId: string, directionId: number) =>
    Effect.tryPromise(async () => {
      await ensureSurfaceSchema(db);

      const routeRow = await db
        .prepare(
          "SELECT id, short_name, long_name, route_type, color, text_color FROM routes WHERE agency_id = ? AND id = ? LIMIT 1",
        )
        .bind(agencyId, routeId)
        .first<SqliteRouteRow>();
      const shapeRow = await db
        .prepare(`
              SELECT id, route_id, direction_id, headsign, polyline, min_lat, max_lat, min_lon, max_lon, point_count, direction_label
              FROM route_shapes
              WHERE agency_id = ? AND route_id = ? AND direction_id = ?
              ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, id ASC
              LIMIT 1
            `)
        .bind(agencyId, routeId, directionId, `${routeId}_${directionId}_canonical`)
        .first<SqliteShapeRow>();

      if (!routeRow || !shapeRow) return Option.none<RouteDetails>();

      const stopsQuery = `
              SELECT s.id, s.code, s.name, s.lat, s.lon, s.wheelchair, s.parent_station, s.routes_json
              FROM route_stops rs
              JOIN stops s ON rs.agency_id = s.agency_id AND rs.stop_id = s.id
              WHERE rs.agency_id = ? AND rs.route_id = ? AND rs.direction_id = ?
              ORDER BY rs.stop_sequence ASC
            `;
      const stopsRes = await db
        .prepare(stopsQuery)
        .bind(agencyId, routeId, directionId)
        .all<SqliteStopRow>();
      return Option.some(
        toRouteDetails(
          routeRow,
          shapeRow,
          stopsRes.results || [],
          stationIndex,
          routeInterpretation,
        ),
      );
    });

  const readRouteRow = (routeId: string) =>
    Effect.tryPromise(async () => {
      await ensureSurfaceSchema(db);
      const row = await db
        .prepare(
          "SELECT id, short_name, long_name, route_type, color, text_color FROM routes WHERE agency_id = ? AND id = ? LIMIT 1",
        )
        .bind(agencyId, routeId)
        .first<SqliteRouteRow>();
      if (!row) return Option.none<SurfaceRoute>();
      return Option.some(mapRowToRoute(row));
    });

  const readAllRouteRows = () =>
    Effect.tryPromise(async () => {
      await ensureSurfaceSchema(db);
      const res = await db
        .prepare(
          "SELECT id, short_name, long_name, route_type, color, text_color FROM routes WHERE agency_id = ? ORDER BY CAST(short_name AS INTEGER), short_name ASC",
        )
        .bind(agencyId)
        .all<SqliteRouteRow>();
      const rows = res.results || [];
      return rows.map(mapRowToRoute);
    });

  // Seeding never removes an agency's last route, so a positive answer holds for the isolate.
  let seeded = false;
  const readHasTopology = Effect.tryPromise(async () => {
    if (seeded) return true;
    await ensureSurfaceSchema(db);
    const row = await db
      .prepare("SELECT 1 AS present FROM routes WHERE agency_id = ? LIMIT 1")
      .bind(agencyId)
      .first<{ present: number }>();
    seeded = row !== null;
    return seeded;
  });

  const readStopsForRoutes = (routeIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      await ensureSurfaceSchema(db);
      // Indexed junction lookup: stop_routes (agency_id, route_id, stop_id)
      // mirrors routes_json membership, including merged co-located routes
      // that have no route_stops rows of their own. One PK-prefix range scan
      // for all routes instead of a json_each full-table scan per route.
      if (routeIds.length === 0) return [];
      const res = await db
        .prepare(
          `SELECT sr.route_id AS route_id, s.id, s.code, s.name, s.lat, s.lon, s.wheelchair, s.parent_station, s.routes_json
               FROM stop_routes sr
               JOIN stops s ON sr.agency_id = s.agency_id AND sr.stop_id = s.id
               WHERE sr.agency_id = ? AND sr.route_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(agencyId, JSON.stringify(routeIds))
        .all<SqliteStopRow & { route_id: string }>();
      // Regroup in input route order. A stop served in both directions has
      // two junction rows; the stops table (and the old json_each scan)
      // yields it once per route.
      const byRoute = new Map<string, SurfaceStop[]>();
      const seen = new Set<string>();
      for (const row of res.results || []) {
        const key = `${row.route_id}:${row.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        let list = byRoute.get(row.route_id);
        if (!list) {
          list = [];
          byRoute.set(row.route_id, list);
        }
        list.push(mapRowToStop(row, stationIndex));
      }
      return routeIds.flatMap((routeId) => byRoute.get(routeId) ?? []);
    });

  const readStopsByIds = (stopIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      await ensureSurfaceSchema(db);
      const query =
        "SELECT id, code, name, lat, lon, wheelchair, parent_station, routes_json FROM stops WHERE agency_id = ? AND id IN (SELECT value FROM json_each(?))";
      const stmt = db.prepare(query).bind(agencyId, JSON.stringify(stopIds));
      const res = await stmt.all<SqliteStopRow>();
      return (res.results || []).map((row) => mapRowToStop(row, stationIndex));
    });

  return {
    readNearbyCandidates,
    readRouteDirectionIds,
    readTripsByBlockStart,
    readBlockRuns,
    readTripTerminals,
    readDirectionsForTrips,
    readRoutesForTrips,
    readTripFactsForRoutes,
    readRouteTerminals,
    readRouteTopologies,
    readCachedRouteDetails,
    readRouteRow,
    readAllRouteRows,
    readHasTopology,
    readStopsForRoutes,
    readStopsByIds,
  };
}

/**
 * Full snapshot materialization over the shared read path: routes in CAST
 * order, shapes per route in direction_id order, stops per shape in
 * stop_sequence order. Routes without shapes emit a single entry with an
 * empty polyline and the canonical dir0 literal so realtime can still run.
 */
export async function fetchTopologySnapshot(
  db: D1DatabaseBinding,
  input: {
    readonly agencyId: string;
    readonly now?: () => number;
    readonly stationIndex?: readonly SchematicStationIndexEntry[];
    readonly routeInterpretation?: RouteInterpretationConfig;
  },
): Promise<StaticSnapshot> {
  const { agencyId, now = () => Date.now(), stationIndex, routeInterpretation } = input;
  await ensureSurfaceSchema(db);

  const routesRes = await db
    .prepare(
      "SELECT id, short_name, long_name, route_type, color, text_color FROM routes WHERE agency_id = ? ORDER BY CAST(short_name AS INTEGER), short_name ASC",
    )
    .bind(agencyId)
    .all<SqliteRouteRow>();
  const routeRows = routesRes.results ?? [];

  const routes: RouteTopology[] = [];
  for (const row of routeRows) {
    const route = mapRowToRoute(row);

    const shapesRes = await db
      .prepare(
        "SELECT id, route_id, direction_id, headsign, polyline, min_lat, max_lat, min_lon, max_lon, point_count, direction_label FROM route_shapes WHERE agency_id = ? AND route_id = ? ORDER BY direction_id ASC",
      )
      .bind(agencyId, route.id)
      .all<SqliteShapeRow>();
    const shapeRows = shapesRes.results ?? [];

    if (shapeRows.length === 0) {
      routes.push({
        routeId: route.id,
        shortName: route.shortName,
        longName: route.longName,
        color: route.color,
        textColor: route.textColor,
        routeType: route.routeType,
        polyline: "",
        directionId: 0,
        headsign: "",
        // Canonical literal from the domain policy, no per-routeType
        // hardcoded literals here.
        directionLabel: getRouteDirectionsForRoute(
          route.routeType,
          route.id,
          routeInterpretation,
        )[0].label,
        stops: [] as const,
      });
      continue;
    }

    // One shared facts map per route so both direction labels resolve from
    // the same headsigns (C1 authority, no per-row canonical fallback).
    const labels = labelsForRoute(
      shapeRows.map((s) => ({
        directionId: Number(s.direction_id),
        headsign: String(s.headsign ?? ""),
        polyline: s.polyline,
      })),
      route.shortName,
    );

    for (const shapeRow of shapeRows) {
      const stopsRes = await db
        .prepare(
          `SELECT s.id, s.code, s.name, s.lat, s.lon, s.wheelchair, s.parent_station, s.routes_json
           FROM route_stops rs
           JOIN stops s ON rs.agency_id = s.agency_id AND rs.stop_id = s.id
           WHERE rs.agency_id = ? AND rs.route_id = ? AND rs.direction_id = ?
           ORDER BY rs.stop_sequence ASC`,
        )
        .bind(agencyId, route.id, shapeRow.direction_id)
        .all<SqliteStopRow>();
      const stopRows = stopsRes.results ?? [];
      const stops = stopRows.map((r) => {
        const s = mapRowToStop(r, stationIndex);
        return {
          id: s.id,
          code: s.code,
          name: s.name,
          lat: s.lat,
          lon: s.lon,
          wheelchair: s.wheelchair,
          parentStation: s.parentStation,
          parentStationId: s.parentStationId,
        };
      });

      const shapeDirId = Number(shapeRow.direction_id);
      const canonicalDirections = getRouteDirectionsForRoute(
        route.routeType,
        route.id,
        routeInterpretation,
      );
      const fallbackLabel =
        canonicalDirections.find((d) => d.directionId === shapeDirId)?.label ??
        canonicalDirections[0].label;
      const directionLabel =
        shapeRow.direction_label && shapeRow.direction_label.trim() !== ""
          ? shapeRow.direction_label.trim()
          : (labels[shapeDirId]?.label ?? fallbackLabel);

      routes.push({
        routeId: route.id,
        shortName: route.shortName,
        longName: route.longName,
        color: route.color,
        textColor: route.textColor,
        routeType: route.routeType,
        polyline: String(shapeRow.polyline ?? ""),
        directionId: shapeDirId,
        headsign: String(shapeRow.headsign ?? ""),
        directionLabel,
        stops,
      });
    }
  }

  return { agencyId, generatedAt: now(), routes };
}

export { compareRouteShortNames };
