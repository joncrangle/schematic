import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import {
  RealtimeError,
  type RealtimeSource,
  type RealtimeFetchOptions,
} from "~/domain/surface/realtimeSource";
import type { ScheduledStopLookup } from "~/domain/surface/scheduledStopTimes";
import type { ArrivalPrediction, LiveVehiclePosition } from "~/domain/surface/types";
import { parseWallClock } from "../wallClock";
import { readVendorDocument, type VendorOptions } from "../vendorDocument";
import { readBearing, readRows } from "../vendorRows";
import { readsStaticSchedules } from "~/infrastructure/gtfs/schedules/artifacts";
import {
  mayHaveDeparted,
  SCHEDULED_ROW,
  withoutDepartedFirstCalls,
  type StopLocations,
} from "./departedFirstCalls";

type Feed = Extract<RealtimeFeedConfig, { kind: "passio" }>;
type BoardFeed = Extract<RealtimeFeedConfig, { kind: "passio_boards" }>;
/** One request answers many stops; keeping them together spares the publisher a burst. */
const BOARD_STOPS_PER_REQUEST = 200;
/** A feed that splits its board still keeps one read to this many plain requests. */
const SPLIT_BOARD_MAX_REQUESTS = 8;
/** How many of those requests one read keeps in flight. */
const SPLIT_BOARD_CONCURRENCY = 3;
/** A stop board lists this many rows for one stop, whatever the request asks for. */
const BOARD_ROWS_PER_STOP = 3;
/**
 * The publisher refused the eighth request of a burst. A read that asks for single-route boards
 * sends this many requests at most, its own boards and the two listings included.
 */
const ROUTE_BOARD_READ_REQUESTS = 6;
/** Uncached single-route boards sent to one host within the window, by every read together. */
const ROUTE_BOARD_BURST = 3;
const ROUTE_BOARD_BURST_MS = 10_000;
/** The publisher refuses bursts, so single-route boards are left alone this long after a failure. */
const ROUTE_BOARD_BACKOFF_MS = 5 * 60_000;
/** A single-route board is reused this long, which halves what a busy hub asks for. */
const ROUTE_BOARD_INTERVAL_SECONDS = 60;
/** Distinct single-route boards one agency asks for in that time, however many cards want them. */
const ROUTE_BOARD_BUDGET = 12;
/** Stop-and-route boards one read asks a `readPatternBoards` feed for; the listing makes seven. */
const PATTERN_BOARD_READ_MAX = 6;
/** Uncached stop-and-route boards for one host in the burst window; the eighth is refused. */
const PATTERN_BOARD_BURST = 6;
/** Distinct stop-and-route boards one agency asks for in a minute. */
const PATTERN_BOARD_BUDGET = 24;
/** A route's row this close to a listed one repeats it under another trip id. */
const SAME_CALL_SECONDS = 120;
/** Which reads' rows are added after which: a later rank only fills what the earlier ones lack. */
const PLAIN_BOARD = 0;
const ROUTE_FIRST_CALL_BOARD = 1;
const ROUTE_BOARD = 2;
const FIRST_CALL_BOARD = 3;
/** A board row this much older than now is from a bus that has gone quiet. */
const CURRENT_ROW_MS = 3 * 60_000;
/**
 * A quiet bus is listed as delayed this long. Its board estimates don't follow it, so it gets no
 * time, and no board was seen keeping a row much longer than this.
 */
const SILENT_BUS_LIMIT_MS = 15 * 60_000;
/** A bus this close is listed as it is, however early: it may be at the stop. */
const DUE_MS = 90_000;
/**
 * A bus ahead of its trip by more than this names the wrong trip, not one it is waiting to start.
 * Listed at that trip's time, it would leave the board while it is near the stop.
 */
const WRONG_TRIP_MS = 60 * 60_000;
/** A row's two times differ by less than this through rounding, ranges and a cached read. */
const COUNTDOWN_GAP_MS = 5 * 60_000;
const identity = Schema.Union([Schema.String, Schema.Number]);
/** A field some rows don't need arrives as null on some tenants. */
const optionalIdentity = Schema.optional(Schema.NullOr(identity));
const etaRowSchema = Schema.Struct({
  busId: Schema.Number,
  tripId: identity,
  routeId: optionalIdentity,
  routeGroupId: optionalIdentity,
  etaUtc: Schema.Number,
  eta: optionalIdentity,
  etaR: optionalIdentity,
  created: Schema.String,
  outdated: identity,
  OOS: identity,
  theStop: Schema.Struct({ stopId: identity, position: optionalIdentity }),
});
/** Board rows are decoded one at a time, so one malformed row cannot blank every stop. */
const boardSchema = Schema.Struct({
  ETAs: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeEtaRow = Schema.decodeUnknownSync(etaRowSchema);
/** A network with nothing running answers every stop with this row, under stop "0000". */
const isNoVehicles = Schema.is(
  Schema.Tuple([Schema.Struct({ eta: Schema.Literal("no vehicles") })]),
);
type EtaRow = typeof etaRowSchema.Type;
/**
 * Whether the board prints no time for a row, which then lists no departure. Its `etaUtc` is only
 * when it was read, and its `etaR` can still say a minute.
 */
const printsNoTime = ({ eta, etaR }: EtaRow) => eta === "--" || etaR === "";
/** The minutes a row counts down, printed as `7`, `1h` or `1h:11m`. */
function countdownMinutes(etaR: EtaRow["etaR"]): number | undefined {
  const parts = /^(?=\d)(?:(\d+)h)?:?(?:(\d+)m?)?$/.exec(String(etaR ?? ""));
  return parts ? Number(parts[1] ?? 0) * 60 + Number(parts[2] ?? 0) : undefined;
}
/**
 * Whether a row counts down to one time and gives a later one as `etaUtc`. The later one is then
 * the timetable's for that trip, and buses seldom came when the countdown said.
 */
function restatesTimetable({ etaR, etaUtc }: EtaRow, now: number): boolean {
  const minutes = countdownMinutes(etaR);
  return minutes !== undefined && etaUtc * 1000 - now > minutes * 60_000 + COUNTDOWN_GAP_MS;
}
/**
 * Gives each bus expected well before the trip it names that trip's timetable time. A trip or stop
 * the timetable lacks keeps its estimate, and so does every row when the timetable can't be read.
 */
async function withoutEarlyEstimates(
  { maxEarlyMinutes }: BoardFeed,
  lookup: ScheduledStopLookup["callsAt"],
  arrivals: readonly ArrivalPrediction[],
  now: number,
): Promise<readonly ArrivalPrediction[]> {
  if (maxEarlyMinutes === undefined || !lookup) return arrivals;
  const mayBeEarly = (row: ArrivalPrediction) =>
    row.isRealtime && !row.isDelayed && row.predictedTime > now + DUE_MS;
  const estimates = arrivals.filter(mayBeEarly);
  if (estimates.length === 0) return arrivals;
  const keyOf = ({ tripId, stopId }: { readonly tripId: string; readonly stopId?: string }) =>
    JSON.stringify([tripId, stopId]);
  const times = new Map<string, number[]>();
  try {
    for (const call of await Effect.runPromise(
      lookup(
        [...new Set(estimates.map((row) => row.routeId))],
        new Set(estimates.map((row) => row.stopId!)),
      ),
    ))
      times.set(keyOf(call), [...(times.get(keyOf(call)) ?? []), call.time]);
  } catch {
    return arrivals;
  }
  return arrivals.map((row) => {
    if (!mayBeEarly(row)) return row;
    // A loop can call twice at one stop.
    const gap = (time: number) => Math.abs(time - row.predictedTime);
    const [scheduled] = [...(times.get(keyOf(row)) ?? [])].sort((a, b) => gap(a) - gap(b));
    const early = scheduled === undefined ? 0 : scheduled - row.predictedTime;
    return scheduled !== undefined && early > maxEarlyMinutes * 60_000 && early <= WRONG_TRIP_MS
      ? { ...row, ...SCHEDULED_ROW, predictedTime: scheduled }
      : row;
  });
}
/** A refused or unreadable board is left alone for one poll, so callers don't retry into a throttle. */
const refusedBoards = new WeakMap<BoardFeed, number>();
/**
 * What has been asked of one host's single-route boards. The boards themselves are cached at the
 * edge, so this is kept there too: an isolate that knew only its own reads would spend its budget
 * on boards already cached and never reach the rest.
 */
interface RouteBoardLedger {
  /** When each board was asked for, by tenant and read. */
  sent: Record<string, number>;
  /** When each tenant's route reads last failed, which pauses those reads alone. */
  refused: Record<string, number>;
}
const routeBoardLedgers = new Map<string, RouteBoardLedger>();
const routeLedgerKey = (host: string) => `https://passio-route-boards.schematic.invalid/v1/${host}`;
const routeLedgerCache = (): Cache | undefined =>
  (globalThis as { caches?: { default?: Cache } }).caches?.default;
const latestTimes = (a: Record<string, number>, b: Record<string, number>) => {
  const merged = { ...a };
  for (const [key, at] of Object.entries(b)) merged[key] = Math.max(at, merged[key] ?? at);
  return merged;
};
async function loadRouteLedger(host: string): Promise<RouteBoardLedger> {
  let shared: Partial<RouteBoardLedger> | undefined;
  try {
    shared = (await (await routeLedgerCache()?.match(routeLedgerKey(host)))?.json()) as
      | Partial<RouteBoardLedger>
      | undefined;
  } catch {
    // Without the edge copy this isolate keeps its own count.
  }
  const ledger = routeBoardLedgers.get(host) ?? { sent: {}, refused: {} };
  ledger.sent = latestTimes(ledger.sent, shared?.sent ?? {});
  ledger.refused = latestTimes(ledger.refused, shared?.refused ?? {});
  routeBoardLedgers.set(host, ledger);
  return ledger;
}
async function saveRouteLedger(host: string, ledger: RouteBoardLedger): Promise<void> {
  try {
    await routeLedgerCache()?.put(
      routeLedgerKey(host),
      new Response(JSON.stringify(ledger), {
        headers: { "Cache-Control": `public, max-age=${ROUTE_BOARD_BACKOFF_MS / 1000}` },
      }),
    );
  } catch {
    // A cache write cannot fail a read.
  }
}
/** A board asked for within its cache time is free; a new one must fit both budgets. */
function routeBoardCost(
  ledger: RouteBoardLedger,
  tenant: string,
  read: string,
  now: number,
  mayAsk: boolean,
  limits = { burst: ROUTE_BOARD_BURST, budget: ROUTE_BOARD_BUDGET },
): "cached" | "new" | "over" {
  for (const [key, at] of Object.entries(ledger.sent))
    if (now - at >= ROUTE_BOARD_INTERVAL_SECONDS * 1000 || now < at) delete ledger.sent[key];
  const key = `${tenant}|${read}`;
  if (ledger.sent[key] !== undefined) return "cached";
  const sent = Object.entries(ledger.sent);
  const burst = sent.filter(([, at]) => now - at < ROUTE_BOARD_BURST_MS).length;
  const ours = sent.filter(([other]) => other.startsWith(`${tenant}|`)).length;
  if (!mayAsk || ours >= limits.budget || burst >= limits.burst) return "over";
  ledger.sent[key] = now;
  return "new";
}
/** The route filter takes one of a route's pattern ids, which only this listing gives. */
const routeListSchema = Schema.Array(
  Schema.Struct({ myid: identity, groupId: optionalIdentity, outdated: optionalIdentity }),
);
/** `silent` is a bus still to be listed, without a time; `gone` is one to leave out. */
function rowState(row: EtaRow, timeZone: string, now: number): "current" | "silent" | "gone" {
  if (Number(row.outdated) !== 0 || Number(row.OOS) !== 0) return "gone";
  const age = now - parseWallClock(row.created, timeZone);
  if (age < -60_000 || age > SILENT_BUS_LIMIT_MS) return "gone";
  return age > CURRENT_ROW_MS ? "silent" : "current";
}
function toArrival(
  row: EtaRow,
  routeId: string,
  stopId: string,
  stopSequence: number,
  predictedTime = row.etaUtc * 1000,
): ArrivalPrediction {
  if (String(row.theStop.stopId) !== stopId)
    throw new Error("Passio response stop identity mismatch");
  return {
    tripId: String(row.tripId),
    routeId,
    stopId,
    vehicleId: String(row.busId),
    directionId: 0,
    directionInferred: true,
    stopSequence,
    predictedTime,
    delaySeconds: 0,
    scheduleRelationship: "SCHEDULED",
    isRealtime: true,
  };
}
const distinctArrivals = (arrivals: readonly ArrivalPrediction[]) => [
  ...new Map(
    arrivals.map((a) => [
      JSON.stringify([a.tripId, a.stopId, a.predictedTime, a.isTerminalCall]),
      a,
    ]),
  ).values(),
];
/** Reads each row alone. A board with rows and none that reads is no board. */
function readEtas(
  body: unknown,
  routeMap: Readonly<Record<string, string>>,
  timeZone: string,
  now: number,
  interval = 0,
): { arrivals: ArrivalPrediction[]; unusable: number; silent: number; untimed: Set<string> } {
  const untimed = new Set<string>();
  const arrivals: ArrivalPrediction[] = [];
  let rows = 0,
    malformed = 0,
    unusable = 0,
    silent = 0,
    cause: unknown;
  for (const [stopId, listed] of Object.entries(Schema.decodeUnknownSync(boardSchema)(body).ETAs))
    for (const value of Array.isArray(listed) ? listed : [listed]) {
      rows++;
      try {
        const row = decodeEtaRow(value);
        const routeId = routeMap[String(row.routeId)];
        const state = rowState(row, timeZone, now);
        if (printsNoTime(row)) {
          if (routeId && state !== "gone") untimed.add(routeId);
          continue;
        }
        const quiet = state === "silent";
        if (state !== "current") silent++;
        if (state === "gone") continue;
        // A time counts whatever notice the row carries, such as a dwelling bus.
        const time = row.etaUtc * 1000;
        if (!routeId) {
          if (!quiet) unusable++;
        } else if (time >= now - (quiet ? 60_000 : interval)) {
          const position = Number(row.theStop.position ?? NaN);
          arrivals.push({
            // A bus still listed as arriving stays due, or a dwelling bus would vanish.
            ...toArrival(row, routeId, stopId, 0, quiet ? now : Math.max(time, now + interval)),
            ...(quiet
              ? { isDelayed: true as const }
              : restatesTimetable(row, now)
                ? SCHEDULED_ROW
                : {}),
            pattern: {
              tripId: String(row.routeId),
              ...(Number.isInteger(position) ? { stopSequence: position } : {}),
            },
          });
        }
      } catch (error) {
        malformed++;
        cause = error;
      }
    }
  if (rows > 0 && malformed === rows) throw new Error("Passio board unreadable", { cause });
  return { arrivals: distinctArrivals(arrivals), unusable: unusable + malformed, silent, untimed };
}
export function decodePassioEtas(
  body: unknown,
  routeMap: Readonly<Record<string, string>>,
  timeZone: string,
  now: number,
): ArrivalPrediction[] {
  return readEtas(body, routeMap, timeZone, now).arrivals;
}
/** Times this close at adjacent pattern positions are one estimate printed twice. */
const STACKED_SECONDS = 2;
/** One bus's board times by pattern position. */
type BusTimes = Map<number, number[]>;
/** One board row that passed the freshness checks, whether or not a card asked for its stop. */
interface BoardCall {
  readonly arrival: ArrivalPrediction;
  readonly wanted: boolean;
  readonly rank: number;
  /** The same stop, bus and pattern position, whichever read listed it. */
  readonly call: string;
  readonly bus: string;
  readonly position: number;
  readonly time: number;
}
/** Static route ids of every listed pattern; a tenant without route groups names it by pattern. */
async function listedPatterns(
  feed: BoardFeed,
  options: VendorOptions,
): Promise<{ toRoute: Map<string, string>; toPattern: Map<string, string> }> {
  const body = await readVendorDocument(options, `${feed.url}?getRoutes=1&deviceId=0`, {
    form: new URLSearchParams({
      json: JSON.stringify({ systemSelected0: feed.userId, amount: 1 }),
    }).toString(),
    interval: 3600,
  });
  const listed =
    body instanceof Object && !Array.isArray(body) ? (body as { all?: unknown }).all : body;
  const toRoute = new Map<string, string>();
  const toPattern = new Map<string, string>();
  // A retired pattern is listed too, so a current one of the same route is preferred.
  for (const route of [...Schema.decodeUnknownSync(routeListSchema)(listed)].sort(
    (a, b) => Number(a.outdated ?? 0) - Number(b.outdated ?? 0),
  )) {
    const routeId = String(route.groupId ?? route.myid);
    toRoute.set(String(route.myid), routeId);
    if (!toPattern.has(routeId)) toPattern.set(routeId, String(route.myid));
  }
  return { toRoute, toPattern };
}
/** Patterns a bus is on now. A route with no bus has no live departure worth a request. */
async function runningPatterns(feed: BoardFeed, options: VendorOptions): Promise<string[]> {
  const { buses } = Schema.decodeUnknownSync(fleetSchema)(
    await readVendorDocument(options, `${feed.url}?getBuses=1&deviceId=0`, {
      form: new URLSearchParams({
        json: JSON.stringify({ s0: Number(feed.userId), sA: 1 }),
      }).toString(),
      interval: feed.pollIntervalSeconds ?? 30,
    }),
  );
  return Object.values(buses)
    .flat()
    .flatMap((bus) =>
      bus instanceof Object && "routeId" in bus
        ? [String((bus as { routeId: unknown }).routeId)]
        : [],
    );
}
/**
 * A route's board adds only the calls the boards themselves lack, so what they list never changes.
 * One trip calls once at a position, however the two reads estimate it.
 */
function mergeCalls(calls: readonly BoardCall[]): BoardCall[] {
  // The two reads can sign one call with different trip ids, so the first-call read replaces it.
  const firstCallRead = new Set(
    calls.filter((row) => row.rank === FIRST_CALL_BOARD).map((row) => row.call),
  );
  const listed = new Map<string, BoardCall[]>();
  const kept = new Set<BoardCall>();
  const keep = (row: BoardCall) => {
    kept.add(row);
    listed.set(row.call, [...(listed.get(row.call) ?? []), row]);
  };
  for (const row of calls)
    if (row.rank === FIRST_CALL_BOARD || (row.rank === PLAIN_BOARD && !firstCallRead.has(row.call)))
      keep(row);
  for (const rank of [ROUTE_FIRST_CALL_BOARD, ROUTE_BOARD])
    for (const row of calls) {
      if (row.rank !== rank) continue;
      const repeated = listed
        .get(row.call)
        ?.some(
          (other) =>
            other.rank !== row.rank &&
            (other.arrival.tripId === row.arrival.tripId ||
              Math.abs(other.time - row.time) <= SAME_CALL_SECONDS),
        );
      if (!repeated) keep(row);
    }
  return calls.filter((row) => kept.has(row));
}
/** Fills requests in order, keeping each group's stops in one request where they fit. */
function packStops(groups: readonly (readonly string[])[], size: number): string[][] {
  const chunks: string[][] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const stops = [...new Set(group)].filter((stopId) => !seen.has(stopId));
    for (const stopId of stops) seen.add(stopId);
    for (let start = 0; start < stops.length; start += size) {
      const part = stops.slice(start, start + size);
      const last = chunks.at(-1);
      if (last && last.length + part.length <= size) last.push(...part);
      else chunks.push(part);
    }
  }
  return chunks;
}
interface PassioBoard {
  readonly arrivals: ArrivalPrediction[];
  readonly partial: boolean;
  /** Whether a stop lists only buses without a time, so its empty list isn't "no departures". */
  readonly lacksTimes: boolean;
  /** Departures that have gone, by trip and stop, which the timetable must not list again. */
  readonly withdrawn?: ReadonlySet<string>;
}
/**
 * Departures as the operator's boards print them: a row with a time counts, whatever notice it
 * carries, and routes join the static feed by the board's route group.
 */
export async function fetchPassioBoardArrivals(
  feed: BoardFeed,
  options: VendorOptions &
    RealtimeFetchOptions & {
      readonly requestStopIds?: ReadonlySet<string>;
      /** Each card's stops, which a split board keeps together so a card needs one request. */
      readonly stationStopIds?: readonly (readonly string[])[];
      readonly getScheduledStopTimes?: ScheduledStopLookup;
      /** The routes that can call at each stop; a stop left out may be served by any route. */
      readonly routesByStop?: ReadonlyMap<string, ReadonlySet<string>>;
      /** The agency's vehicles, read only when they could show that a listed departure has gone. */
      readonly getVehicles?: () => Promise<readonly LiveVehiclePosition[]>;
      readonly stopLocations?: StopLocations;
    },
): Promise<PassioBoard> {
  const wanted = options.stopIds ?? new Set<string>();
  const asked = [...new Set([...(options.requestStopIds ?? []), ...wanted])].sort();
  const holdsWanted = (stops: readonly string[]) => stops.some((stopId) => wanted.has(stopId));
  // Chunks are cut from the whole request set so their URLs match across callers.
  const cut = (size: number) =>
    packStops(
      [
        ...(feed.stopsPerRequest ? (options.stationStopIds ?? []) : []),
        ...asked.map((stopId) => [stopId]),
      ],
      size,
    );
  let size = feed.stopsPerRequest ?? BOARD_STOPS_PER_REQUEST;
  let chunks = cut(size);
  // A read of many scattered stops takes larger chunks instead of a burst of small ones.
  while (
    size < BOARD_STOPS_PER_REQUEST &&
    chunks.filter(holdsWanted).length > SPLIT_BOARD_MAX_REQUESTS
  ) {
    size = Math.min(size * 2, BOARD_STOPS_PER_REQUEST);
    chunks = cut(size);
  }
  const holdingWanted = chunks.filter(holdsWanted);
  /** A `primary` read is the card's board itself; a route board only adds to one. */
  const read = (stops: string[], firstCalls: boolean, pattern?: string, primary = !pattern) => ({
    stops,
    firstCalls,
    pattern,
    primary,
  });
  // One stop and route a request, for every route that calls there.
  const pairs = [...wanted].sort().map((stopId) => ({
    stopId,
    routeIds: [...(options.routesByStop?.get(stopId) ?? options.routeIds ?? [])]
      .filter((routeId) => !options.routeIds?.size || options.routeIds.has(routeId))
      .sort(),
  }));
  const patternPairs = pairs.flatMap(({ stopId, routeIds }) =>
    routeIds.map((routeId) => ({ stopId, routeId })),
  );
  const readsPatterns =
    feed.readPatternBoards === true &&
    patternPairs.length > 0 &&
    pairs.every(({ routeIds }) => routeIds.length > 0) &&
    patternPairs.length <=
      Math.min(PATTERN_BOARD_READ_MAX, Math.floor(options.maxSubrequests ?? 40) - 1);
  // A stack shows only beside its neighbour's row, which can sit in a chunk no card asked for.
  // Those chunks come last, so a refusal there cannot cost the cards their own board.
  const neighbours =
    feed.collapseStackedCalls && holdingWanted.length > 0
      ? chunks.filter((stops) => !holdingWanted.includes(stops))
      : [];
  const phases = [
    holdingWanted.map((stops) => read(stops, false)),
    feed.readFirstCalls ? holdingWanted.map((stops) => read(stops, true)) : [],
    neighbours.map((stops) => read(stops, false)),
  ];
  const reads = phases.flat();
  let selected = reads.slice(0, Math.max(0, Math.floor(options.maxSubrequests ?? 40)));
  const interval = (feed.pollIntervalSeconds ?? 30) * 1000;
  const clock = options.now ?? Date.now;
  const callsByRead = new Map<(typeof reads)[number], BoardCall[]>();
  /** Wanted stops whose board came back full, so it may have left a departure out. */
  const fullStops = new Set<string>();
  let routeFailed = false;
  // Whether the wanted stops listed a bus that stopped reporting, and one still reporting.
  let listedSilent = false,
    listedCurrent = false;
  /** Wanted stops listing a bus the board gives no time for. */
  const untimedStops = new Set<string>();
  let reached = 0,
    boardsRead = 0,
    incomplete = selected.length < reads.length,
    cause: unknown;
  // Too many stops and routes for one read: the plain boards are read, which may omit departures.
  if (feed.readPatternBoards && !readsPatterns && wanted.size > 0) incomplete = true;
  const refused = () => {
    const refusedAt = refusedBoards.get(feed);
    return refusedAt !== undefined && clock() >= refusedAt && clock() - refusedAt < interval;
  };
  const readBoard = async (selectedRead: (typeof reads)[number]) => {
    const { stops, firstCalls, pattern, primary } = selectedRead;
    const full: string[] = [];
    const calls: BoardCall[] = [];
    callsByRead.set(selectedRead, calls);
    let document: Readonly<Record<string, unknown>>;
    try {
      const url = new URL(feed.url);
      for (const [key, value] of Object.entries({
        eta: "3",
        deviceId: "0",
        stopIds: stops.join(","),
        userId: feed.userId,
        // Asking for pattern position 1 lists departures where the plain board omits them.
        ...(firstCalls ? { position: "1" } : {}),
        // Position 0 filters nothing, but without it a route's board can answer in another shape.
        ...(pattern ? { routeId: pattern, position: firstCalls ? "1" : "0" } : {}),
      }))
        url.searchParams.set(key, value);
      const body = await readVendorDocument(options, url.href, {
        interval: pattern ? ROUTE_BOARD_INTERVAL_SECONDS : interval / 1000,
      });
      document = Schema.decodeUnknownSync(boardSchema)(body).ETAs;
    } catch (error) {
      if (pattern) {
        incomplete = true;
        routeFailed = true;
        if (primary) cause = error;
        return full;
      }
      cause = error;
      refusedBoards.set(feed, clock());
      return full;
    }
    const now = clock();
    const requested = new Set(stops);
    let rows = 0,
      malformed = 0;
    for (const [stopId, listed] of Object.entries(document)) {
      // A network with no vehicles answers with a placeholder under a stop id nobody asks for.
      if (!requested.has(stopId)) continue;
      const asksFor = wanted.has(stopId);
      const values = Array.isArray(listed) ? listed : [listed];
      if (asksFor && values.length >= BOARD_ROWS_PER_STOP) full.push(stopId);
      for (const value of values) {
        // A route's board with nothing live answers with untimed-position predictions, not calls.
        if (pattern && value instanceof Object && Object.hasOwn(value, "solidEta")) continue;
        if (asksFor) rows++;
        try {
          const row = decodeEtaRow(value);
          const isUntimed = printsNoTime(row);
          // A tenant without route groups sends null and names the static route itself.
          const group = row.routeGroupId;
          const routeId = String((group === null ? row.routeId : group) ?? "");
          if (!routeId && isUntimed) continue;
          if (!routeId) throw new Error("Passio row without a route");
          if (asksFor && options.routeIds?.size && !options.routeIds.has(routeId)) {
            // Only a route group is known to name a static route.
            if (group === null && !pattern && !isUntimed) incomplete = true;
            continue;
          }
          const state = rowState(row, feed.timeZone, now);
          if (isUntimed) {
            if (asksFor && state !== "gone") untimedStops.add(stopId);
            continue;
          }
          if (state === "current") listedCurrent ||= asksFor;
          else listedSilent ||= asksFor;
          if (state === "gone") continue;
          const quiet = state === "silent";
          // The pattern position tells a loop's first call from the arrival that ends it.
          const position = Number(row.theStop.position ?? NaN);
          if (asksFor && row.etaUtc * 1000 < now - interval) continue;
          // A bus the board still lists as arriving stays due, or a dwelling bus would vanish.
          // A delayed call carries when it was read, a millisecond apart along the pattern.
          const due = quiet
            ? now + (Number.isInteger(position) ? position : 0)
            : Math.max(row.etaUtc * 1000, now + interval);
          const arrival: ArrivalPrediction = {
            ...toArrival(row, routeId, stopId, Number.isInteger(position) ? position : 0, due),
            ...(quiet
              ? { isDelayed: true as const }
              : restatesTimetable(row, now)
                ? SCHEDULED_ROW
                : {}),
            // A bus dwelling where a loop ends and starts is due at one time for both calls.
            ...(position === 1 ? { isTerminalCall: false } : {}),
          };
          const bus = `${row.busId}|${routeId}`;
          calls.push({
            // The board signs some trip ids negative; the trip itself is the static one.
            arrival: { ...arrival, tripId: arrival.tripId.replace(/^-/, "") },
            wanted: asksFor,
            rank: pattern
              ? firstCalls
                ? ROUTE_FIRST_CALL_BOARD
                : ROUTE_BOARD
              : firstCalls
                ? FIRST_CALL_BOARD
                : PLAIN_BOARD,
            call: `${stopId}|${bus}|${position}`,
            bus,
            position,
            time: row.etaUtc,
          });
        } catch (error) {
          if (!asksFor) continue;
          malformed++;
          cause = error;
        }
      }
    }
    if (malformed > 0 && primary) incomplete = true;
    // A response with nothing legible for these stops is no read at all.
    if (primary && (rows === 0 || malformed < rows)) {
      reached++;
      if (!firstCalls) boardsRead++;
    }
    if (!pattern) for (const stopId of full) fullStops.add(stopId);
    return full;
  };
  /** A full board is asked for again one route at a time, which shows each route's own rows. */
  const readRouteBoards = async (): Promise<(typeof reads)[number][]> => {
    const stopsByRoute = new Map<string, string[]>();
    for (const stopId of [...fullStops].sort()) {
      const serving = [...(options.routesByStop?.get(stopId) ?? options.routeIds ?? [])].filter(
        (routeId) => !options.routeIds?.size || options.routeIds.has(routeId),
      );
      // One route's board is the board already read.
      if (serving.length < 2) continue;
      for (const routeId of serving)
        stopsByRoute.set(routeId, [...(stopsByRoute.get(routeId) ?? []), stopId]);
    }
    if (stopsByRoute.size === 0) return [];
    // The route and bus listings are the two requests ahead of the route boards.
    let budget = Math.floor(options.maxSubrequests ?? 40) - selected.length - 2;
    let uncached = ROUTE_BOARD_READ_REQUESTS - selected.length - 2;
    // Choosing not to ask leaves the boards' own listing as it was, so none of these mark it.
    if (refused() || budget < 0) return [];
    const host = new URL(feed.url).host;
    const ledger = await loadRouteLedger(host);
    const failedAt = ledger.refused[feed.userId];
    if (
      failedAt !== undefined &&
      clock() >= failedAt &&
      clock() - failedAt < ROUTE_BOARD_BACKOFF_MS
    )
      return [];
    const pause = async () => {
      ledger.refused[feed.userId] = clock();
      await saveRouteLedger(host, ledger);
    };
    let listing: Awaited<ReturnType<typeof listedPatterns>>;
    let running: Set<string>;
    try {
      listing = await listedPatterns(feed, options);
      running = new Set(
        (await runningPatterns(feed, options)).map(
          (pattern) => listing.toRoute.get(pattern) ?? pattern,
        ),
      );
    } catch {
      incomplete = true;
      await pause();
      return [];
    }
    // A board can also name a route no bus reports yet.
    for (const calls of callsByRead.values())
      for (const row of calls) running.add(row.arrival.routeId);
    const sent: (typeof reads)[number][] = [];
    const queue: (typeof reads)[number][] = [];
    // A route with no row at a full stop is the missing departure, then those listing fewest.
    const listedCalls = new Map<string, Set<string>>();
    for (const row of [...callsByRead.values()].flat()) {
      const at = `${row.arrival.stopId}|${row.arrival.routeId}`;
      listedCalls.set(at, (listedCalls.get(at) ?? new Set()).add(row.call));
    }
    const rowsAt = (routeId: string, stops: readonly string[]) =>
      stops.map((stopId) => listedCalls.get(`${stopId}|${routeId}`)?.size ?? 0);
    const fewest = ([a, atA]: [string, string[]], [b, atB]: [string, string[]]) => {
      const [first, second] = [rowsAt(a, atA), rowsAt(b, atB)];
      const total = (rows: number[]) => rows.reduce((sum, n) => sum + n, 0);
      return (
        Math.min(...first) - Math.min(...second) ||
        total(first) - total(second) ||
        a.localeCompare(b)
      );
    };
    for (const [routeId, stops] of [...stopsByRoute].sort(fewest)) {
      const pattern = listing.toPattern.get(routeId);
      if (!pattern || !running.has(routeId)) continue;
      for (let start = 0; start < stops.length; start += size)
        queue.push(read(stops.slice(start, start + size), false, pattern));
    }
    // One at a time: these are the requests that add up to a burst.
    while (queue.length > 0 && budget > 0 && !refused() && !routeFailed) {
      const next = queue.shift()!;
      // Boards left for a later read, which finds these ones cached and asks for those.
      const cost = routeBoardCost(ledger, feed.userId, JSON.stringify(next), clock(), uncached > 0);
      if (cost === "over") continue;
      if (cost === "new") {
        uncached--;
        // Written before the request, so a read starting meanwhile counts it.
        await saveRouteLedger(host, ledger);
      }
      budget--;
      sent.push(next);
      const full = await readBoard(next);
      if (routeFailed) await pause();
      // A route's own board can fill with arrivals and still leave a waiting departure out.
      if (feed.readFirstCalls && !next.firstCalls && full.length > 0)
        queue.push(read(full, true, next.pattern));
    }
    return sent;
  };
  /**
   * Departures as the operator's own stop popup asks for them: one stop and route at a time. The
   * plain board can leave a whole stop out.
   */
  const readPatternBoards = async (): Promise<(typeof reads)[number][] | undefined> => {
    if (refused()) return undefined;
    const host = new URL(feed.url).host;
    const ledger = await loadRouteLedger(host);
    const failedAt = ledger.refused[feed.userId];
    if (
      failedAt !== undefined &&
      clock() >= failedAt &&
      clock() - failedAt < ROUTE_BOARD_BACKOFF_MS
    )
      return undefined;
    const pause = async () => {
      ledger.refused[feed.userId] = clock();
      await saveRouteLedger(host, ledger);
    };
    let listing: Awaited<ReturnType<typeof listedPatterns>>;
    try {
      listing = await listedPatterns(feed, options);
    } catch {
      await pause();
      return undefined;
    }
    const sent: (typeof reads)[number][] = [];
    for (const { stopId, routeId } of patternPairs) {
      // Any pattern of a route filters its board to that route.
      const pattern = listing.toPattern.get(routeId);
      const next = pattern ? read([stopId], false, pattern, true) : undefined;
      const cost =
        next &&
        routeBoardCost(ledger, feed.userId, JSON.stringify(next), clock(), true, {
          burst: PATTERN_BOARD_BURST,
          budget: PATTERN_BOARD_BUDGET,
        });
      // A board left unasked is a departure list this read lacks.
      if (!next || cost === "over") {
        incomplete = true;
        continue;
      }
      if (cost === "new") await saveRouteLedger(host, ledger);
      sent.push(next);
      await readBoard(next);
      if (routeFailed) {
        incomplete = true;
        await pause();
        break;
      }
    }
    return sent;
  };
  const patternReads = readsPatterns ? await readPatternBoards() : undefined;
  if (patternReads) {
    for (const phase of phases) phase.length = 0;
    selected = [];
  } else if (readsPatterns) incomplete = true;
  const concurrency = feed.stopsPerRequest ? SPLIT_BOARD_CONCURRENCY : 1;
  let routeReads: (typeof reads)[number][] = [];
  for (const [index, phase] of phases.entries()) {
    // Full boards are known once the cards' own reads are in; neighbours come after.
    if (index === 2 && boardsRead > 0 && !patternReads) routeReads = await readRouteBoards();
    const queue = phase.filter((candidate) => selected.includes(candidate));
    // A refusal stops every read not yet sent.
    const work = async () => {
      while (queue.length > 0 && !refused()) await readBoard(queue.shift()!);
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, work));
  }
  // Reads can finish in any order; the rows keep the order they were asked in.
  const calls = [...selected, ...(patternReads ?? []), ...routeReads].flatMap(
    (selectedRead) => callsByRead.get(selectedRead) ?? [],
  );
  if (holdingWanted.length > 0 && boardsRead === 0)
    throw new Error("Passio departure boards unavailable", { cause });
  const kept = mergeCalls(calls);
  const times = new Map<string, BusTimes>();
  for (const row of kept) {
    if (!Number.isInteger(row.position)) continue;
    const bus = times.get(row.bus) ?? new Map<number, number[]>();
    bus.set(row.position, [...(bus.get(row.position) ?? []), row.time]);
    times.set(row.bus, bus);
  }
  // The first call of a stack is the estimate; the stops behind it repeat that time.
  const stackedBehind = (row: BoardCall) =>
    feed.collapseStackedCalls === true &&
    times
      .get(row.bus)
      ?.get(row.position - 1)
      ?.some((time) => Math.abs(time - row.time) <= STACKED_SECONDS) === true;
  const arrivals = kept
    .filter((row) => row.wanted && (row.arrival.isDelayed || !stackedBehind(row)))
    .map((row) => row.arrival);
  const lookup = readsStaticSchedules(feed) ? options.getScheduledStopTimes?.callsAt : undefined;
  /** The board as it was read, wherever the timetable can't say which departures have gone. */
  const withoutDeparted = async (): Promise<
    Pick<PassioBoard, "withdrawn"> & { readonly arrivals: readonly ArrivalPrediction[] }
  > => {
    const firsts = new Set(kept.filter((row) => row.position === 1).map((row) => row.arrival));
    const rows = arrivals.filter((row) => firsts.has(row));
    if (!lookup || rows.length === 0) return { arrivals };
    const timetable = await Effect.runPromise(
      lookup([...new Set(rows.map((row) => row.routeId))], new Set(rows.map((row) => row.stopId!))),
    ).catch(() => []);
    if (!mayHaveDeparted(rows, calls, timetable, clock())) return { arrivals };
    const spare = Math.floor(options.maxSubrequests ?? 40) - selected.length - routeReads.length;
    const vehicles = spare > 0 ? ((await options.getVehicles?.().catch(() => [])) ?? []) : [];
    return withoutDepartedFirstCalls(
      arrivals,
      calls,
      timetable,
      vehicles,
      options.stopLocations ?? new Map(),
      clock(),
    );
  };
  // With nothing current at any stop, a silent board can't be told from a frozen one.
  if (listedSilent && !listedCurrent) incomplete = true;
  const ahead = await withoutDeparted();
  return {
    arrivals: distinctArrivals(
      await withoutEarlyEstimates(
        feed,
        options.getScheduledStopTimes?.callsAt,
        ahead.arrivals,
        clock(),
      ),
    ),
    withdrawn: ahead.withdrawn,
    partial: reached < selected.length || incomplete,
    // The timetable lists such a bus's trip where the feed declares it.
    lacksTimes:
      feed.untrackedTrips !== "timetable" &&
      [...untimedStops].some((stopId) => arrivals.every((call) => call.stopId !== stopId)),
  };
}
export async function fetchPassioArrivals(
  feed: Feed,
  options: VendorOptions & RealtimeFetchOptions,
): Promise<PassioBoard> {
  const requests = Object.entries(feed.stopRoutes)
    .filter(
      ([stopId, patterns]) =>
        (!options.stopIds?.size || options.stopIds.has(stopId)) &&
        patterns.some((pattern) => {
          const routeId = feed.routeMap[pattern];
          return (
            routeId &&
            (!options.routeIds?.size || options.routeIds.has(routeId)) &&
            (!options.stopIdsByRoute?.get(routeId)?.size ||
              options.stopIdsByRoute.get(routeId)!.has(stopId))
          );
        }),
    )
    .map(([stopId]) => stopId);
  const selected = requests.slice(0, Math.max(0, Math.floor(options.maxSubrequests ?? 40)));
  const arrivals: ArrivalPrediction[] = [];
  let failed = 0,
    silent = 0,
    lacksTimes = false;
  for (const request of selected) {
    try {
      const url = new URL(feed.url);
      // Omitting routeId asks the public board for every live pattern serving this stop.
      for (const [key, value] of Object.entries({
        eta: "3",
        deviceId: "0",
        stopIds: request,
        userId: feed.userId,
      }))
        url.searchParams.set(key, value);
      const body = await readVendorDocument(options, url.href, {
        interval: feed.pollIntervalSeconds ?? 30,
      });
      const { "0000": placeholder, ...listed } = Schema.decodeUnknownSync(boardSchema)(body).ETAs;
      const data = {
        ETAs: placeholder === undefined || isNoVehicles(placeholder) ? listed : { placeholder },
      };
      const now = (options.now ?? Date.now)();
      const interval = (feed.pollIntervalSeconds ?? 30) * 1000;
      const read = readEtas(data, feed.routeMap, feed.timeZone, now, interval);
      if (read.unusable > 0) failed++;
      silent += read.silent;
      const isAsked = (routeId: string) =>
        (!options.routeIds?.size || options.routeIds.has(routeId)) &&
        (!options.stopIdsByRoute?.get(routeId)?.size ||
          options.stopIdsByRoute.get(routeId)!.has(request));
      const listedHere = read.arrivals.filter((a) => a.stopId === request && isAsked(a.routeId));
      lacksTimes ||= listedHere.length === 0 && [...read.untimed].some(isAsked);
      arrivals.push(...listedHere);
    } catch {
      failed++;
    }
  }
  // With nothing current at any stop, a silent board can't be told from a frozen one.
  if (selected.length && arrivals.length === 0 && (failed === selected.length || silent > 0))
    throw new Error("Passio departure boards unavailable");
  // With only quiet buses, the delayed calls can't be told from a frozen feed.
  const onlyQuiet = silent > 0 && arrivals.every((a) => a.isDelayed);
  return {
    arrivals: distinctArrivals(arrivals),
    partial: failed > 0 || selected.length < requests.length || onlyQuiet,
    lacksTimes,
  };
}
const fleetSchema = Schema.Struct({
  buses: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)),
});
const decodeBus = Schema.decodeUnknownSync(
  Schema.Struct({
    busId: Schema.Number,
    userId: identity,
    routeId: identity,
    tripId: identity,
    latitude: Schema.String,
    longitude: Schema.String,
    calculatedCourse: Schema.optional(Schema.Unknown),
    created: Schema.String,
    outdated: identity,
    outOfService: identity,
  }),
);
async function vehicles(
  feed: Feed,
  options: VendorOptions,
  filter?: RealtimeFetchOptions,
): Promise<{ vehicles: LiveVehiclePosition[]; partial: boolean }> {
  const data = Schema.decodeUnknownSync(fleetSchema)(
    await readVendorDocument(options, `${feed.url}?getBuses=1&deviceId=0`, {
      form: new URLSearchParams({
        json: JSON.stringify({ s0: Number(feed.userId), sA: 1 }),
      }).toString(),
      interval: feed.pollIntervalSeconds ?? 30,
    }),
  );
  const now = (options.now ?? Date.now)();
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: feed.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const { items, partial } = readRows(
    Object.values(data.buses).flat(),
    (value): LiveVehiclePosition | undefined => {
      // A network with no vehicles lists one placeholder in place of a bus.
      if (value instanceof Object && Object.hasOwn(value, "-1")) return undefined;
      const row = decodeBus(value);
      const routeId = feed.routeMap[String(row.routeId)] ?? "";
      if (
        String(row.userId) !== feed.userId ||
        Number(row.outdated) ||
        Number(row.outOfService) ||
        (routeId && filter?.routeIds?.size && !filter.routeIds.has(routeId))
      )
        return undefined;
      const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/.exec(row.created);
      if (!match) {
        // An unreadable unassigned row must not fail the routed fleet.
        if (!routeId) return undefined;
        throw new Error("Invalid Passio vehicle observation time");
      }
      const hour = (Number(match[1]) % 12) + (match[3] === "PM" ? 12 : 0);
      let timestamp = parseWallClock(
        `${date} ${String(hour).padStart(2, "0")}:${match[2]}:00`,
        feed.timeZone,
      );
      if (timestamp > now + 12 * 3600000) timestamp -= 86400000;
      if (now - timestamp > 180000 || timestamp > now + 60000) return undefined;
      const latitude = Number(row.latitude.trim() || NaN),
        longitude = Number(row.longitude.trim() || NaN);
      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 ||
        Math.abs(longitude) > 180
      )
        throw new Error("Invalid Passio vehicle position");
      return {
        vehicleId: String(row.busId),
        tripId: String(row.tripId),
        routeId,
        directionId: 0,
        latitude,
        longitude,
        bearing: readBearing(row.calculatedCourse),
        timestamp,
      };
    },
  );
  const unique = new Map<string, LiveVehiclePosition>();
  for (const vehicle of items) {
    const { vehicleId, routeId, timestamp } = vehicle;
    const previous = unique.get(vehicleId);
    const routedOverUnrouted = routeId && previous && !previous.routeId;
    const newer = previous && previous.timestamp < timestamp && (routeId || !previous.routeId);
    if (!previous || routedOverUnrouted || newer) unique.set(vehicleId, vehicle);
  }
  return { vehicles: [...unique.values()], partial };
}
export function createPassioRealtimeSource(
  options: VendorOptions & { readonly agencyId: string; readonly feed: Feed },
): RealtimeSource {
  return {
    fetchRealtime: (_topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          const budget = Math.max(0, Math.floor(filter?.maxSubrequests ?? 12));
          const [v, a] = await Promise.allSettled([
            budget > 0
              ? vehicles(options.feed, options, filter)
              : Promise.reject(new Error("Vehicle budget exhausted")),
            filter?.vehiclesOnly
              ? Promise.resolve({ arrivals: [], partial: false })
              : fetchPassioArrivals(options.feed, {
                  ...options,
                  ...filter,
                  maxSubrequests: Math.max(0, budget - 1),
                }),
          ]);
          // Without departures to keep, a lost vehicle list is a failed read, not an empty fleet.
          if (v.status === "rejected" && filter?.vehiclesOnly) throw v.reason;
          if (v.status === "rejected" && a.status === "rejected") throw a.reason;
          return {
            agencyId: options.agencyId,
            updatedAt: (options.now ?? Date.now)(),
            vehicles: v.status === "fulfilled" ? v.value.vehicles : [],
            arrivals: a.status === "fulfilled" ? a.value.arrivals : [],
            partial:
              v.status === "rejected" ||
              a.status === "rejected" ||
              v.value.partial ||
              a.value.partial,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: options.agencyId,
            message: "Passio realtime unavailable",
            cause,
          }),
      }),
  };
}
