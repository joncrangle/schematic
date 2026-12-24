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

interface TripTerminalRow {
  readonly trip_id: string;
  readonly direction_id: number | string;
  readonly terminal_stop_id: string;
  readonly terminal_stop_sequence: number;
  readonly headsign: string | null;
  readonly route_short_name: string | null;
  readonly pattern_first_stop_id: string | null;
  readonly pattern_last_stop_id: string | null;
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
   * The table stores one row per group with that group's trip ids as a JSON
   * array, so the join expands the arrays rather than matching one row per
   * trip. `json_each` does the expansion and the membership test inside SQLite,
   * which keeps the response proportional to the trips actually asked about
   * instead of shipping every trip id on the route (GO's UP route alone is
   * ~28k) to filter on the client.
   *
   * The requested ids are bound as a single JSON array parameter rather than as
   * one placeholder each. That keeps the statement at three bound parameters
   * for any number of trips, so it cannot approach D1's 100 bound-parameter
   * ceiling no matter how many predictions a stop carries. The route filter is
   * the primary key's leading prefix, so this stays a single indexed range scan
   * over one route's groups.
   */
  const readDirectionsForTrips = (routeId: string, tripIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      if (tripIds.length === 0) return new Map<string, number>();
      await ensureSurfaceSchema(db);
      const directions = new Map<string, number>();
      const res = await db
        .prepare(
          `SELECT j.value AS trip_id, r.direction_id AS direction_id
             FROM route_direction_trips r, json_each(r.trip_ids) j
            WHERE r.agency_id = ? AND r.route_id = ?
              AND j.value IN (SELECT value FROM json_each(?))`,
        )
        .bind(agencyId, routeId, JSON.stringify(tripIds))
        .all<{ trip_id: string; direction_id: number | string }>();
      for (const row of res.results ?? []) directions.set(row.trip_id, Number(row.direction_id));
      return directions;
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
      const readRuns = async (dates: readonly Date[]) => {
        const missing = [...routeByTrip].filter(([tripId]) => !found.has(tripId));
        if (missing.length === 0) return [];
        const result = await db
          .prepare(`SELECT r.route_id, j.value AS run
          FROM route_trip_blocks r, json_each(r.trips) j
          WHERE r.agency_id = ? AND r.route_id IN (SELECT value FROM json_each(?))
            ${dates.length ? `AND (${dates.map(() => RUNS_ON_SQL).join(" OR ")})` : ""}
            AND json_extract(j.value, '$[1]') IN (SELECT value FROM json_each(?))`)
          .bind(
            agencyId,
            JSON.stringify([...new Set(missing.map(([, routeId]) => routeId))]),
            ...dates.flatMap(runsOnParams),
            JSON.stringify(missing.map(([tripId]) => tripId)),
          )
          .all<{ route_id: string; run: string }>();
        return result.results ?? [];
      };
      const addRun = (row: { readonly route_id: string; readonly run: string }) => {
        const [blockStart, tripId, directionId, firstStopId, lastStopId, next] = JSON.parse(
          row.run,
        ) as [string, string, number, string?, string?, [string, string, number, number, string]?];
        if (!firstStopId || !lastStopId) return;
        found.set(tripId, {
          lastStopId,
          own: {
            tripId,
            routeId: row.route_id,
            directionId,
            startSeconds: Number(blockStart.slice(blockStart.lastIndexOf("|") + 1)),
            firstStopId,
          },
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
      // A route filed by date holds months of trips, so only services running about now are opened.
      const dates = [-1, 0, 1].map((days) => new Date(Date.now() + days * 86_400_000));
      for (const row of await readRuns(dates)) addRun(row);
      // A trip can run on a day its calendar leaves out.
      for (const row of await readRuns([])) addRun(row);
      return found;
    });

  const readTripTerminals = (routeId: string, tripIds: readonly string[]) =>
    Effect.tryPromise(async () => {
      const terminals = new Map<string, TripTerminal>();
      if (tripIds.length === 0) return terminals;
      await ensureSurfaceSchema(db);
      const res = await db
        .prepare(`WITH wanted AS (SELECT value AS trip_id FROM json_each(?)),
        ends AS (SELECT r.agency_id, r.route_id, j.value AS trip_id, r.direction_id,
            r.terminal_stop_id, r.terminal_stop_sequence
          FROM route_trip_terminals r, json_each(r.trip_ids) j
          WHERE r.agency_id = ? AND r.route_id = ? AND j.value IN (SELECT trip_id FROM wanted)),
        signs AS (SELECT k.value AS trip_id, h.headsign
          FROM route_trip_headsigns h, json_each(h.trip_ids) k
          WHERE h.agency_id = ? AND h.route_id = ? AND k.value IN (SELECT trip_id FROM wanted))
        SELECT ends.trip_id, ends.direction_id, ends.terminal_stop_id,
          ends.terminal_stop_sequence, signs.headsign, ${ROUTE_SHORT_NAME}, ${PATTERN_ENDS}
        FROM ends LEFT JOIN signs ON signs.trip_id = ends.trip_id`)
        .bind(JSON.stringify(tripIds), agencyId, routeId, agencyId, routeId)
        .all<TripTerminalRow>();
      for (const row of res.results ?? []) terminals.set(row.trip_id, mapRowToTripTerminal(row));
      return terminals;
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
      const wantedByRoute = new Map<string, ReadonlySet<string>>();
      const allTripIds = new Set<string>();
      for (const [routeId, tripIds] of tripIdsByRoute) {
        if (tripIds.length === 0) continue;
        wantedByRoute.set(routeId, new Set(tripIds));
        facts.set(routeId, { terminals: new Map(), directions: new Map() });
        for (const tripId of tripIds) allTripIds.add(tripId);
      }
      if (facts.size === 0) return facts;
      await ensureSurfaceSchema(db);
      const routesJson = JSON.stringify([...facts.keys()]);
      const tripsJson = JSON.stringify([...allTripIds]);
      const [directions, terminals] = await Promise.all([
        db
          .prepare(
            `SELECT r.route_id, j.value AS trip_id, r.direction_id
               FROM route_direction_trips r, json_each(r.trip_ids) j
              WHERE r.agency_id = ? AND r.route_id IN (SELECT value FROM json_each(?))
                AND j.value IN (SELECT value FROM json_each(?))
              ORDER BY r.route_id, r.direction_id`,
          )
          .bind(agencyId, routesJson, tripsJson)
          .all<{ route_id: string; trip_id: string; direction_id: number | string }>(),
        db
          .prepare(`WITH wanted AS (SELECT value AS trip_id FROM json_each(?)),
          wanted_routes AS (SELECT value AS route_id FROM json_each(?)),
          ends AS (SELECT r.agency_id, r.route_id, j.value AS trip_id, r.direction_id,
              r.terminal_stop_id, r.terminal_stop_sequence
            FROM route_trip_terminals r, json_each(r.trip_ids) j
            WHERE r.agency_id = ? AND r.route_id IN (SELECT route_id FROM wanted_routes)
              AND j.value IN (SELECT trip_id FROM wanted)),
          signs AS (SELECT h.route_id, k.value AS trip_id, h.headsign
            FROM route_trip_headsigns h, json_each(h.trip_ids) k
            WHERE h.agency_id = ? AND h.route_id IN (SELECT route_id FROM wanted_routes)
              AND k.value IN (SELECT trip_id FROM wanted))
          SELECT ends.route_id, ends.trip_id, ends.direction_id, ends.terminal_stop_id,
            ends.terminal_stop_sequence, signs.headsign, ${ROUTE_SHORT_NAME}, ${PATTERN_ENDS}
          FROM ends LEFT JOIN signs
            ON signs.route_id = ends.route_id AND signs.trip_id = ends.trip_id`)
          .bind(tripsJson, routesJson, agencyId, agencyId)
          .all<TripTerminalRow & { route_id: string }>(),
      ]);
      for (const row of directions.results ?? []) {
        if (wantedByRoute.get(row.route_id)?.has(row.trip_id)) {
          facts.get(row.route_id)?.directions.set(row.trip_id, Number(row.direction_id));
        }
      }
      for (const row of terminals.results ?? []) {
        if (wantedByRoute.get(row.route_id)?.has(row.trip_id)) {
          facts.get(row.route_id)?.terminals.set(row.trip_id, mapRowToTripTerminal(row));
        }
      }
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
