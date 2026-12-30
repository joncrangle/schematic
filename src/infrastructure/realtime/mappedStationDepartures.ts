import * as Effect from "effect/Effect";
import type { RealtimeFeedConfig, StationDeparturesResponseMapping } from "~/agencies/types";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { directionIdForLabel, directionLabelFor } from "~/domain/surface/direction";
import { routeIdsMatch } from "~/domain/surface/routeIds";
import { parseWallClock } from "./wallClock";
import { fetchDecodedFeeds, TransportFailure } from "./fetchDecodedFeeds";
import { RealtimeError, type RealtimeSource } from "~/domain/surface/realtimeSource";
import type { GenericGtfsRealtimeSourceOptions } from "./genericGtfsRealtimeSource";

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim() || undefined
    : undefined;
}
function mappedFlag(value: unknown): boolean {
  return value === true || value === "true" || value === 1 || value === "1";
}
function departureTime(value: string, timeZone?: string, localTimeNow?: number): number {
  if (localTimeNow !== undefined) {
    if (!timeZone || !/^\d{2}:\d{2}:\d{2}$/.test(value))
      throw new Error("Invalid local departure time");
    const [hour, minute, second] = value.split(":").map(Number);
    if (hour > 47 || minute > 59 || second > 59) throw new Error("Invalid local departure time");
    const date = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(localTimeNow);
    const midnight = Date.parse(`${date}T00:00:00Z`);
    let day = Math.floor(hour / 24);
    const clock = `${String(hour % 24).padStart(2, "0")}:${value.slice(3)}`;
    const resolve = () =>
      parseWallClock(
        `${new Date(midnight + day * 86400000).toISOString().slice(0, 10)} ${clock}`,
        timeZone,
      );
    let result = resolve();
    if (result < localTimeNow - 6 * 3600000) {
      day += 1;
      result = resolve();
    } else if (result > localTimeNow + 18 * 3600000) {
      day -= 1;
      result = resolve();
    }
    return result;
  }
  if (timeZone && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value))
    return parseWallClock(value.slice(0, 19).replace("T", " "), timeZone);
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value))
    throw new Error("Departure timestamp requires an offset or declared time zone");
  return Date.parse(value);
}
/** Reads "1:05 pm" on the day its row gives, or else on the day nearest the read. */
function clockTime(clock: unknown, timeZone: string, now: number, date?: unknown): number {
  const [, hour, minute, half] =
    /^(1[0-2]|0?[1-9]):([0-5]\d) ?([ap])\.?m\.?$/i.exec(String(clock)) ?? [];
  if (!hour) throw new Error("Invalid departure clock time");
  const hours = (Number(hour) % 12) + (half!.toLowerCase() === "p" ? 12 : 0);
  const time = `${String(hours).padStart(2, "0")}:${minute}:00`;
  if (date === undefined) return departureTime(time, timeZone, now);
  const day = /^(\d{4}-\d{2}-\d{2})(?:T00:00:00)?$/.exec(String(date))?.[1];
  if (!day) throw new Error("Invalid departure clock date");
  return parseWallClock(`${day} ${time}`, timeZone);
}
const EPOCH_UNIT_MS: Partial<Record<string, number>> = {
  "epoch-seconds": 1000,
  "epoch-milliseconds": 1,
};
function epochTime(value: unknown, unitMs: number): number {
  return typeof value === "number" && value > 0 ? value * unitMs : NaN;
}
function isCancelled(value: unknown): boolean {
  return mappedFlag(value) || /^(?:cancell?ed|skipped)$/i.test(String(value));
}
function mappedField(value: unknown, path: string | undefined): unknown {
  if (!path) return undefined;
  if (path === "$") return value;
  return path
    .split(".")
    .reduce<unknown>(
      (current, key) =>
        typeof current === "object" && current !== null
          ? (current as Record<string, unknown>)[key]
          : undefined,
      value,
    );
}
/** Flattens `{ [changing key]: [{ [direction]: [departure] }] }`; anything else is unreadable. */
function keyedGroupRows(body: unknown): readonly unknown[] {
  const answers = typeof body === "object" && body !== null ? Object.values(body) : [];
  if (answers.length !== 1 || !Array.isArray(answers[0]))
    throw new Error("Invalid keyed departure groups");
  return answers[0].flatMap((group: unknown) =>
    Object.values(typeof group === "object" && group !== null ? group : { group }).flatMap(
      (rows: unknown) => {
        if (!Array.isArray(rows)) throw new Error("Invalid keyed departure group");
        return rows as unknown[];
      },
    ),
  );
}
/** Minutes late in "On Time" or "5 min". Other words give no delay, so the call stays as timed. */
function statusDelayMinutes(value: unknown): number | undefined {
  const status = String(value).trim();
  if (/^on[ -]?time$/i.test(status)) return 0;
  const minutes = /^(-?\d+) ?min(?:ute)?s?$/i.exec(status)?.[1];
  return minutes === undefined ? undefined : Number(minutes);
}
/** The routes that serve a stop, and those of the other stops that share its board. */
interface BoardRoutes {
  readonly served: readonly string[];
  readonly shared: readonly string[];
}

/**
 * The route of a row: the first of its fields whose route serves the stop. The board proves the
 * train calls there, so one named only by other lines goes on a line that serves the stop. Null
 * when the board is shared and the train belongs to the other stop, whose card lists it.
 */
function mappedRouteId(
  row: unknown,
  { routeIdField, routeFallbackFields = [], routeAliases }: StationDeparturesResponseMapping,
  routes: BoardRoutes | undefined,
): string | null | undefined {
  const named = [routeIdField, ...routeFallbackFields].flatMap((field) => {
    const raw = trimmedString(mappedField(row, field));
    const routeId = routeAliases && raw ? routeAliases[raw] : raw;
    return routeId ? [routeId] : [];
  });
  if (!routeFallbackFields.length) return named[0];
  const oneOf = (ids: readonly string[] | undefined) =>
    named.find((routeId) => ids?.some((id) => routeIdsMatch(routeId, id)));
  const own = oneOf(routes?.served);
  if (own) return own;
  return oneOf(routes?.shared) ? null : (routes?.served[0] ?? named[0]);
}

/**
 * Single place that decides both the direction index and whether the operator
 * stated it. Compass words/abbreviations, inbound/outbound literals, and
 * numeric 0/1 all count as stated; anything else falls back to 0 and is
 * marked inferred so schematic endpoint geometry must not replace it.
 */
function classifyMappedDirection(direction: unknown): {
  readonly directionId: number;
  readonly directionAuthoritative: boolean;
  readonly rawDirection: string | undefined;
} {
  const rawDirection = trimmedString(direction)?.toLowerCase();
  const compassLabel = rawDirection ? directionLabelFor(rawDirection) : "";
  const directionId = compassLabel
    ? (directionIdForLabel(compassLabel) ?? 0)
    : direction === 1 || direction === "1"
      ? 1
      : 0;
  const directionAuthoritative =
    Boolean(compassLabel) ||
    rawDirection === "outbound" ||
    rawDirection === "inbound" ||
    direction === 0 ||
    direction === "0" ||
    direction === 1 ||
    direction === "1";
  return { directionId, directionAuthoritative, rawDirection };
}

export function decodeMappedStationDepartures(
  body: unknown,
  stopId: string,
  mapping: StationDeparturesResponseMapping,
  lineIds: readonly string[] | undefined,
  now = Date.now(),
  boardRoutes?: BoardRoutes,
  liveWithinMinutes?: number,
): readonly ArrivalPrediction[] {
  if (mapping.networkStations) {
    const network = mapping.networkStations;
    const stations = mappedField(body, network.path);
    const code = network.stopCodes[stopId];
    if (!Array.isArray(stations) || !code) throw new Error("Unknown network station identity");
    const matches = stations.filter((station) => mappedField(station, network.idField) === code);
    if (matches.length !== 1) throw new Error("Missing or duplicate network station");
    const groups = mappedField(matches[0], network.groupsField);
    if (!Array.isArray(groups)) throw new Error("Invalid network station groups");
    const rows = groups.flatMap((group) => {
      const messages = mappedField(group, mapping.departuresField);
      if (!Array.isArray(messages)) throw new Error("Invalid network station messages");
      return messages.map((message) => {
        if (typeof message !== "object" || !message) throw new Error("Invalid network departure");
        return { ...group, ...message };
      });
    });
    const { networkStations: _, ...fields } = mapping;
    return decodeMappedStationDepartures(
      rows,
      stopId,
      { ...fields, routesPath: "$", departuresField: "$" },
      lineIds,
      now,
      undefined,
      liveWithinMinutes,
    ).map((arrival) => ({
      ...arrival,
      tripId: mapping.tripIdField
        ? arrival.tripId
        : `board-${code}-${arrival.routeId}-${arrival.directionId}-${arrival.headsign ?? ""}-${arrival.predictedTime}`,
      rawEntityId: undefined,
    }));
  }
  const { emptyAnswer } = mapping;
  if (emptyAnswer && trimmedString(mappedField(body, emptyAnswer.field)) === emptyAnswer.value)
    return [];
  const routes = mapping.keyedGroups ? keyedGroupRows(body) : mappedField(body, mapping.routesPath);
  if (!Array.isArray(routes)) throw new Error("Station departures routes were not an array");
  const arrivals: ArrivalPrediction[] = [];
  const epochUnitMs = EPOCH_UNIT_MS[mapping.timeFormat ?? ""];
  const liveUntil = now + (liveWithinMinutes ?? Infinity) * 60_000;
  for (const [routeIndex, route] of routes.entries()) {
    const routeId = mappedRouteId(route, mapping, boardRoutes);
    if (routeId === null) continue;
    const departures =
      mapping.departuresField === "$" ? [route] : mappedField(route, mapping.departuresField);
    if (!routeId || !Array.isArray(departures)) throw new Error("Invalid station departures route");
    if (lineIds?.length && !lineIds.some((id) => routeIdsMatch(routeId, id))) continue;
    if (
      mappedFlag(mappedField(route, mapping.stopClosedField)) ||
      mappedFlag(mappedField(body, mapping.stopClosedField)) ||
      (!mapping.terminalPattern && mappedFlag(mappedField(route, mapping.terminalField)))
    )
      continue;
    const direction =
      mappedField(route, mapping.directionField) ?? mappedField(body, mapping.directionField);
    const headsign = trimmedString(mappedField(route, mapping.headsignField));
    for (const [index, departure] of departures.entries()) {
      if (mapping.realtimeOnly && !mappedFlag(mappedField(departure, mapping.realtimeField)))
        continue;
      if (
        isCancelled(mappedField(departure, mapping.cancelledField)) ||
        mappedFlag(mappedField(departure, mapping.offRouteField)) ||
        mappedFlag(mappedField(departure, mapping.stopClosedField)) ||
        (!mapping.terminalPattern && mappedFlag(mappedField(departure, mapping.terminalField)))
      )
        continue;
      if (
        mapping.realtimePresenceField &&
        trimmedString(mappedField(departure, mapping.realtimePresenceField)) === undefined
      )
        continue;
      const statusMinutes = mapping.delayStatus
        ? statusDelayMinutes(mappedField(departure, mapping.delayStatus.field))
        : undefined;
      if (statusMinutes !== undefined && statusMinutes === mapping.delayStatus?.cancelledMinutes)
        continue;
      const departureDirection = mappedField(departure, mapping.directionField) ?? direction;
      const aliasedDirection =
        mapping.directionAliases?.[String(departureDirection)] ?? departureDirection;
      const capturedDirection = mapping.directionPattern
        ? new RegExp(mapping.directionPattern, "u").exec(String(aliasedDirection))?.[1]
        : aliasedDirection;
      if (mapping.directionPattern && capturedDirection !== "0" && capturedDirection !== "1")
        throw new Error("Invalid mapped departure direction");
      const { directionId, directionAuthoritative, rawDirection } =
        classifyMappedDirection(capturedDirection);
      const rawTime = mappedField(departure, mapping.timeField);
      const time =
        mapping.timeFormat === "countdown-seconds" &&
        typeof rawTime === "string" &&
        /^\d+(?:\.\d+)?$/.test(rawTime)
          ? Number(rawTime)
          : rawTime;
      const rawMarker = mappedField(departure, mapping.realtimeMarkerField);
      // A board may state tracking as true or false rather than as a bus ID.
      const marker = trimmedString(typeof rawMarker === "boolean" ? String(rawMarker) : rawMarker);
      const isTimetabled =
        marker !== undefined &&
        mapping.untrackedPattern !== undefined &&
        new RegExp(mapping.untrackedPattern, "u").test(marker);
      const isTracked = marker !== undefined && !isTimetabled;
      const rawUpdatedAt = mappedField(departure, mapping.updatedAtField);
      // A countdown to a trip no bus is assigned to yet may not say when it was counted from.
      if (mapping.updatedAtField && mapping.realtimeMarkerField && !isTracked && !rawUpdatedAt)
        continue;
      const updatedAt = mapping.updatedAtField
        ? departureTime(String(rawUpdatedAt), mapping.timeZone)
        : undefined;
      if (
        updatedAt !== undefined &&
        (!Number.isFinite(updatedAt) ||
          updatedAt > now + 60_000 ||
          now - updatedAt > (mapping.maxAgeSeconds ?? 120) * 1000)
      )
        throw new Error("Stale station departure estimate");
      const rawScheduled = mappedField(departure, mapping.scheduledTimeField);
      const scheduled = !mapping.scheduledTimeField
        ? undefined
        : epochUnitMs
          ? epochTime(rawScheduled, epochUnitMs)
          : departureTime(
              String(rawScheduled),
              mapping.timeZone,
              mapping.timeFormat === "local-time" ? now : undefined,
            );
      if (scheduled !== undefined && !Number.isFinite(scheduled))
        throw new Error("Invalid scheduled departure timestamp");
      const isUnpredicted = rawTime == null && scheduled !== undefined;
      const publishedTime = isUnpredicted
        ? scheduled
        : mapping.timeFormat === "countdown-seconds"
          ? typeof time === "number" &&
            Number.isFinite(time) &&
            time >= 0 &&
            updatedAt !== undefined
            ? updatedAt + time * 1000
            : NaN
          : epochUnitMs
            ? epochTime(rawTime, epochUnitMs)
            : mapping.timeFormat === "clock-12h"
              ? clockTime(
                  rawTime,
                  mapping.timeZone!,
                  now,
                  mapping.dateField
                    ? (mappedField(departure, mapping.dateField) ?? null)
                    : undefined,
                )
              : typeof time === "string"
                ? departureTime(
                    time,
                    mapping.timeZone,
                    mapping.timeFormat === "local-time" ? now : undefined,
                  )
                : NaN;
      const predictedTime = publishedTime + (statusMinutes ?? 0) * 60_000;
      if (!Number.isFinite(predictedTime))
        throw new Error("Invalid absolute station departure timestamp");
      const scheduledTime = scheduled ?? publishedTime;
      const sign = trimmedString(mappedField(departure, mapping.headsignField)) ?? headsign;
      const departureHeadsign =
        sign && mapping.headsignPattern
          ? (new RegExp(mapping.headsignPattern, "u").exec(sign)?.[1] ?? sign)
          : sign;
      const endsHere =
        (mapping.terminalPattern !== undefined &&
          new RegExp(mapping.terminalPattern, "u").test(
            trimmedString(mappedField(departure, mapping.terminalField)) ?? "",
          )) ||
        (departureHeadsign !== undefined &&
          departureHeadsign ===
            trimmedString(mappedField(departure, mapping.terminalStationField)));
      const isLive =
        !isUnpredicted &&
        (mapping.realtimeMarkerField
          ? isTracked
          : mapping.timeFormat === "countdown-seconds" ||
            mapping.realtimePresenceField !== undefined ||
            mappedFlag(mappedField(departure, mapping.realtimeField)));
      // A late bus stays live: moved to its scheduled time, it could be dropped as departed.
      const isFar = predictedTime > liveUntil && scheduledTime > liveUntil;
      const isUnstated =
        !isUnpredicted &&
        (mapping.realtimeMarkerField
          ? marker === undefined
          : mappedField(departure, mapping.realtimeField) == null);
      // A board that states a delay for a row is following it, marker or not.
      const isUnmarked =
        mapping.unmarkedIsScheduled === true && marker === undefined && !statusMinutes;
      // Rows Core dashes of its own accord stay departures at a terminus.
      const isDashed = isUnmarked || isFar;
      arrivals.push({
        tripId:
          trimmedString(mappedField(departure, mapping.tripIdField)) ??
          `station-${stopId}-${routeIndex}-${index}`,
        routeId,
        directionId,
        directionAuthoritative,
        directionInferred: !directionAuthoritative,
        stopId,
        stopSequence: mapping.stopSequenceField
          ? Number(mappedField(departure, mapping.stopSequenceField))
          : 0,
        predictedTime: isFar ? scheduledTime : predictedTime,
        delaySeconds: isFar
          ? 0
          : mapping.delaySecondsField
            ? Number(mappedField(departure, mapping.delaySecondsField))
            : (predictedTime - scheduledTime) / 1000,
        scheduleRelationship: "SCHEDULED",
        isRealtime: !isFar && isLive,
        ...(!isLive && !isDashed && isUnstated ? { livenessUnknown: true as const } : {}),
        ...(isTimetabled || isDashed ? { isTimetabled: true as const } : {}),
        ...(isDashed && !isTimetabled ? { listedDeparture: true as const } : {}),
        rawEntityId: `station-${stopId}-${routeIndex}-${index}|${rawDirection ?? directionId}`,
        ...(departureHeadsign ? { headsign: departureHeadsign } : {}),
        ...(endsHere ? { isTerminalCall: true } : {}),
      });
    }
  }
  return arrivals;
}

type MappedFeed = Extract<RealtimeFeedConfig, { kind: "station_departures" }>;
type Options = Pick<
  GenericGtfsRealtimeSourceOptions,
  "agencyId" | "fetch" | "now" | "getSecret" | "devProxyOrigin"
>;
interface CachedRead {
  readonly expiresAt: number;
  readonly value: Promise<unknown>;
}
const reads = new WeakMap<typeof fetch, Map<string, CachedRead>>();

/** A board asks for many stops, so a host that answers none is waited on once, not per batch. */
const HOST_SILENCE_MS = 30_000;
const hosts = new WeakMap<
  typeof fetch,
  Map<string, { readonly answeredAt: number; readonly silentUntil: number }>
>();

/** WordPress nonces last at least twelve hours, so an hour-old one still works. */
const PAGE_TOKEN_MS = 60 * 60 * 1000;
/** Held in memory alone and never logged. */
const pageTokens = new WeakMap<
  typeof fetch,
  Map<string, { readonly expiresAt: number; readonly token: string }>
>();

async function readPageToken(opts: Options, feed: MappedFeed): Promise<string> {
  const { url, field } = feed.pageToken!;
  const response = await opts.fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Page token read failed with HTTP ${response.status}`);
  const token = mappedField(await response.json().catch(() => undefined), field);
  if (typeof token !== "string" || !/^[\w.-]{1,512}$/.test(token))
    throw new Error("Page token is missing");
  return token;
}

/** Runs a read with the page's token, once more with a new one if a kept token fails. */
async function withPageToken<Value>(
  opts: Options,
  feed: MappedFeed,
  read: (headers: Readonly<Record<string, string>> | undefined) => Promise<Value>,
): Promise<Value> {
  if (!feed.pageToken) return read(feed.headers);
  const { url, headerName } = feed.pageToken;
  const now = (opts.now ?? Date.now)();
  const tokens = pageTokens.get(opts.fetch) ?? new Map();
  pageTokens.set(opts.fetch, tokens);
  const kept = tokens.get(url);
  if (kept && kept.expiresAt > now)
    try {
      return await read({ ...feed.headers, [headerName]: kept.token });
    } catch {
      tokens.delete(url);
    }
  const token = await readPageToken(opts, feed);
  const value = await read({ ...feed.headers, [headerName]: token });
  tokens.set(url, { expiresAt: now + PAGE_TOKEN_MS, token });
  return value;
}

function requestedStopId(feed: MappedFeed, stopId: string): string {
  const id = feed.requestStopNames
    ? feed.requestStopNames[stopId]
    : feed.requestStopIdPattern
      ? new RegExp(feed.requestStopIdPattern, "u").exec(stopId)?.[1]
      : stopId;
  if (!id) throw new Error("Stop does not match request identity pattern");
  return id;
}

function boardRoutes(
  feed: MappedFeed,
  stopId: string,
  routesAt: (stopId: string) => readonly string[],
): BoardRoutes | undefined {
  if (!feed.responseMapping?.routeFallbackFields) return undefined;
  const names = feed.requestStopNames ?? {};
  return {
    served: routesAt(stopId),
    shared: Object.keys(names)
      .filter((id) => id !== stopId && names[id] === names[stopId])
      .flatMap(routesAt),
  };
}

/** A board that reads the same for a stop with no buses left and for one the publisher dropped. */
export class EmptyBoardError extends Error {
  constructor() {
    super("Empty departure board cannot establish service");
  }
}

/** Station and surface callers share one bounded read for each stop and credential. */
export async function fetchMappedStationDepartures(
  opts: Options,
  feed: MappedFeed,
  stopId: string,
  routesAt: (stopId: string) => readonly string[] = () => [],
): Promise<readonly ArrivalPrediction[]> {
  return decodeMappedStationDepartures(
    await readDocument(opts, feed, [requestedStopId(feed, stopId)]),
    stopId,
    feed.responseMapping!,
    feed.lineIds,
    (opts.now ?? Date.now)(),
    boardRoutes(feed, stopId, routesAt),
    feed.liveWithinMinutes,
  );
}

/**
 * One stop's rows under the trip feed's own trip IDs, less those the operator has cancelled.
 * `partial` means its cancellations could not be read, so a row may be cancelled.
 */
export async function fetchAddedDepartures(
  opts: Options,
  feed: MappedFeed,
  stopId: string,
): Promise<{ readonly predictions: readonly ArrivalPrediction[]; readonly partial: boolean }> {
  const { tripId: template, serviceDayStartHour, cancellations } = feed.addsToTripFeed!;
  const [rows, withdrawn] = await Promise.all([
    fetchMappedStationDepartures(opts, feed, stopId),
    cancellations
      ? readDocument(opts, { ...feed, url: cancellations.url }, [])
          .then((body) => withdrawnTripIds(body, requestedStopId(feed, stopId), cancellations))
          .catch(() => undefined)
      : new Set<string>(),
  ]);
  const serviceDay = new Intl.DateTimeFormat("en-CA", { timeZone: feed.responseMapping!.timeZone });
  return {
    partial: withdrawn === undefined,
    predictions: rows
      .filter(({ tripId }) => !withdrawn?.has(tripId))
      .map((row) => {
        const scheduled = row.predictedTime - row.delaySeconds * 1000;
        const date = serviceDay
          .format(scheduled - serviceDayStartHour * 3_600_000)
          .replaceAll("-", "");
        const fields: Record<string, string> = { date, routeId: row.routeId, tripId: row.tripId };
        return {
          ...row,
          // The board lists departures alone, so none of its rows is a trip ending here.
          isTerminalCall: false,
          ...(row.headsign ? { isHeadsignFallback: true as const } : {}),
          tripId: template.replace(/\{(date|routeId|tripId)\}/g, (_, field) => fields[field]!),
        };
      }),
  };
}

/** The trips an operator lists as cancelled, or as no longer serving this stop. */
function withdrawnTripIds(
  body: unknown,
  stopId: string,
  source: NonNullable<NonNullable<MappedFeed["addsToTripFeed"]>["cancellations"]>,
): ReadonlySet<string> {
  const trips = mappedField(body, source.tripsPath);
  if (!Array.isArray(trips)) throw new Error("Cancelled trips were not an array");
  const { stops } = source;
  const isFalse = (value: unknown) => value != null && !mappedFlag(value);
  return new Set(
    trips.flatMap((trip) => {
      const calls = stops && mappedField(trip, stops.path);
      const isWithdrawn =
        isCancelled(mappedField(trip, source.cancelledField)) ||
        (Array.isArray(calls) &&
          calls.some(
            (call) =>
              trimmedString(mappedField(call, stops!.stopIdField)) === stopId &&
              (isCancelled(mappedField(call, stops!.cancelledField)) ||
                isFalse(mappedField(call, stops!.servedField))),
          ));
      return isWithdrawn ? (trimmedString(mappedField(trip, source.tripIdField)) ?? []) : [];
    }),
  );
}

/** One unknown stop can refuse a whole request, so it is left out for this long once found. */
const REFUSED_STOP_MS = 60 * 60_000;
/** Further requests one read may spend finding the stops a publisher refuses. */
const MAX_SPLIT_REQUESTS = 8;
const refusedStops = new WeakMap<typeof fetch, Map<string, number>>();

/** The publisher answered without the stop list, which is how it refuses a request. */
class RefusedStops extends Error {}

/**
 * Reads many stops with as few requests as the feed allows. Each stop settles alone: one the
 * answer leaves out, or whose rows can't be read, rejects without losing the others.
 */
export async function fetchMappedStopDepartures(
  opts: Options,
  feed: MappedFeed,
  stopIds: readonly string[],
): Promise<ReadonlyMap<string, PromiseSettledResult<readonly ArrivalPrediction[]>>> {
  const batch = feed.stopBatch!;
  const now = (opts.now ?? Date.now)();
  const refused = refusedStops.get(opts.fetch) ?? new Map<string, number>();
  refusedStops.set(opts.fetch, refused);
  const settled = new Map<string, PromiseSettledResult<readonly ArrivalPrediction[]>>();
  const refusalKey = (id: string) => JSON.stringify([opts.agencyId, feed.url, id]);
  const requestedIds = new Map<string, string>();
  const reject = (stops: readonly string[], reason: unknown) => {
    for (const stop of stops) settled.set(stop, { status: "rejected", reason });
  };
  for (const stopId of new Set(stopIds)) {
    try {
      const id = requestedStopId(feed, stopId);
      if ((refused.get(refusalKey(id)) ?? 0) > now) throw new RefusedStops("Stop refused");
      requestedIds.set(stopId, id);
    } catch (reason) {
      reject([stopId], reason);
    }
  }
  const newlyRefused: string[] = [];
  let splitsLeft = MAX_SPLIT_REQUESTS;
  const read = async (stops: readonly string[]): Promise<void> => {
    try {
      const body = await readDocument(
        opts,
        feed,
        stops.map((stop) => requestedIds.get(stop)!),
      );
      const { completeWhen } = batch;
      const answers = completeWhen ? undefined : mappedField(body, batch.answeredPath);
      if (
        completeWhen &&
        trimmedString(mappedField(body, completeWhen.path)) !== completeWhen.value
      )
        throw new Error("Departure answer is not complete");
      if (!completeWhen && !Array.isArray(answers))
        throw new RefusedStops("Departure answer names no stops");
      const answered = Array.isArray(answers)
        ? new Set(answers.map((answer) => trimmedString(mappedField(answer, batch.answeredField))))
        : undefined;
      // A publisher with nothing due at any stop may leave the list out.
      const rows = mappedField(body, feed.responseMapping!.routesPath) ?? [];
      if (!Array.isArray(rows)) throw new Error("Station departures were not an array");
      const rowsByStop = new Map<string | undefined, unknown[]>();
      for (const row of rows) {
        const id = trimmedString(mappedField(row, batch.stopField));
        const stopRows = rowsByStop.get(id);
        if (stopRows) stopRows.push(row);
        else rowsByStop.set(id, [row]);
      }
      for (const stop of stops) {
        const id = requestedIds.get(stop)!;
        try {
          if (answered && !answered.has(id))
            throw new Error("Departure answer leaves out this stop");
          settled.set(stop, {
            status: "fulfilled",
            value: decodeMappedStationDepartures(
              rowsByStop.get(id) ?? [],
              stop,
              { ...feed.responseMapping!, routesPath: "$" },
              feed.lineIds,
              (opts.now ?? Date.now)(),
              undefined,
              feed.liveWithinMinutes,
            ),
          });
        } catch (reason) {
          reject([stop], reason);
        }
      }
    } catch (reason) {
      if (!(reason instanceof RefusedStops)) return reject(stops, reason);
      if (stops.length === 1) newlyRefused.push(requestedIds.get(stops[0]!)!);
      if (stops.length === 1 || splitsLeft < 2) return reject(stops, reason);
      splitsLeft -= 2;
      const middle = Math.ceil(stops.length / 2);
      await Promise.all([read(stops.slice(0, middle)), read(stops.slice(middle))]);
    }
  };
  // One order gives one address, so callers after the same stops share the answer.
  const wanted = [...requestedIds.keys()].sort();
  for (let i = 0; i < wanted.length; i += batch.maxStops)
    await read(wanted.slice(i, i + batch.maxStops));
  // An outage can refuse every stop alike, which says nothing against any one of them.
  if ([...settled.values()].some(({ status }) => status === "fulfilled"))
    for (const id of newlyRefused) refused.set(refusalKey(id), now + REFUSED_STOP_MS);
  return settled;
}

function readDocument(
  opts: Options,
  feed: MappedFeed,
  requestedIds: readonly string[],
): Promise<unknown> {
  const now = (opts.now ?? Date.now)();
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: feed.dateTimezone ?? "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(now)
    .replaceAll("-", "");
  const url = feed.url
    .replaceAll("{stopId}", requestedIds.map(encodeURIComponent).join(","))
    .replaceAll("{date}", date)
    .replaceAll(
      "{timestamp}",
      String(
        Math.floor(now / (Math.max(12, feed.pollIntervalSeconds ?? 12) * 1000)) *
          Math.max(12, feed.pollIntervalSeconds ?? 12) *
          1000,
      ),
    );
  const key = JSON.stringify([
    opts.agencyId,
    url,
    feed.responseMapping,
    feed.lineIds,
    feed.pollIntervalSeconds,
    feed.auth,
    feed.headers,
    feed.pageToken,
    feed.emptyBoardIsError,
    feed.auth && "secretName" in feed.auth && feed.auth.secretName
      ? opts.getSecret?.(feed.auth.secretName)
      : undefined,
  ]);
  let cache = reads.get(opts.fetch);
  if (!cache) {
    cache = new Map();
    reads.set(opts.fetch, cache);
  }
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;
  const known = hosts.get(opts.fetch) ?? new Map();
  hosts.set(opts.fetch, known);
  const { origin, host } = new URL(url);
  const clock = opts.now ?? Date.now;
  if (now < (known.get(origin)?.silentUntil ?? 0))
    return Promise.reject(new Error(`${host} did not answer moments ago`));
  if (cache.size >= 512) cache.delete(cache.keys().next().value!);
  const value = withPageToken(opts, feed, async (headers) => {
    const result = await Effect.runPromise(
      fetchDecodedFeeds(
        [
          {
            url,
            auth: feed.auth,
            headers,
            devProxyPrefix: feed.devProxyPrefix,
            format: "json",
            decode: (bytes) =>
              Effect.try({
                try: () => {
                  const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
                  if (feed.emptyBoardIsError && Array.isArray(payload) && payload.length === 0)
                    throw new EmptyBoardError();
                  return payload;
                },
                catch: (cause) => cause,
              }),
            mapError: (cause) => cause,
          },
        ],
        {
          fetch: opts.fetch,
          getSecret: opts.getSecret,
          devProxyOrigin: opts.devProxyOrigin,
          attempts: 1,
          timeoutMs: 8000,
        },
      ),
    );
    const answeredAt = known.get(origin)?.answeredAt ?? -Infinity;
    if (!(result.firstError instanceof TransportFailure && result.firstError.timedOut))
      known.set(origin, { answeredAt: clock(), silentUntil: 0 });
    else if (answeredAt < now)
      known.set(origin, { answeredAt, silentUntil: clock() + HOST_SILENCE_MS });
    if (!result.usable.length) throw result.firstError ?? new Error("Departure read failed");
    return result.usable[0]!;
  });
  cache.set(key, {
    value,
    expiresAt: now + Math.max(12000, (feed.pollIntervalSeconds ?? 12) * 1000),
  });
  return value;
}

/** Per-stop APIs only fetch requested nearby stops, never every stop on a route. */
export function createMappedDeparturesSource(
  opts: GenericGtfsRealtimeSourceOptions,
  feeds: readonly MappedFeed[],
): RealtimeSource {
  return {
    fetchRealtime: (topology, filter) =>
      Effect.tryPromise({
        try: async () => {
          if (filter?.vehiclesOnly)
            return {
              agencyId: opts.agencyId,
              updatedAt: (opts.now ?? Date.now)(),
              vehicles: [],
              arrivals: [],
            };
          if (!filter?.stopIds?.size && !filter?.stopIdsByRoute?.size)
            throw new Error("Per-stop departures require a stop allowlist");
          const requested = new Map<string, Set<string>>();
          for (const route of topology.routes) {
            if (filter.routeIds?.size && !filter.routeIds.has(route.routeId)) continue;
            const stops = filter.stopIdsByRoute?.get(route.routeId) ?? filter.stopIds;
            for (const stop of route.stops) {
              if (!stops?.has(stop.id)) continue;
              const routes = requested.get(stop.id) ?? new Set<string>();
              routes.add(route.routeId);
              requested.set(stop.id, routes);
            }
          }
          const routesAt = (stopId: string) =>
            topology.routes
              .filter((route) => route.stops.some((stop) => stop.id === stopId))
              .map((route) => route.routeId);
          const jobs = [...requested].flatMap(([stopId, routeIds]) =>
            feeds
              .filter(
                (feed) => !feed.lineIds?.length || feed.lineIds.some((id) => routeIds.has(id)),
              )
              .map((feed) => ({ stopId, routeIds, feed })),
          );
          const batches = new Map(
            feeds
              .filter((feed) => feed.stopBatch)
              .map((feed) => [
                feed,
                fetchMappedStopDepartures(
                  opts,
                  feed,
                  jobs.filter((job) => job.feed === feed).map(({ stopId }) => stopId),
                ),
              ]),
          );
          const limit = Math.max(0, Math.min(40, filter.maxSubrequests ?? 40) - batches.size);
          const selected = [
            ...jobs.filter(({ feed }) => feed.stopBatch),
            ...jobs.filter(({ feed }) => !feed.stopBatch).slice(0, limit),
          ];
          const readJob = async ({ stopId, feed }: (typeof jobs)[number]) => {
            const batch = batches.get(feed);
            if (!batch) return fetchMappedStationDepartures(opts, feed, stopId, routesAt);
            const result = (await batch).get(stopId)!;
            if (result.status === "rejected") throw result.reason;
            return result.value;
          };
          const results: PromiseSettledResult<readonly ArrivalPrediction[]>[] = [];
          for (let i = 0; i < selected.length; i += 4)
            results.push(
              ...(await Promise.allSettled(
                selected
                  .slice(i, i + 4)
                  .map(async (job) =>
                    (await readJob(job)).filter((arrival) => job.routeIds.has(arrival.routeId)),
                  ),
              )),
            );
          const successful = results.filter((r) => r.status === "fulfilled");
          if (results.length && !successful.length)
            throw new Error("All stop departure reads failed");
          return {
            agencyId: opts.agencyId,
            updatedAt: (opts.now ?? Date.now)(),
            vehicles: [],
            arrivals: successful.flatMap((r) => r.value),
            partial: successful.length < jobs.length,
          };
        },
        catch: (cause) =>
          new RealtimeError({
            agencyId: opts.agencyId,
            message: "Per-stop departures unavailable",
            cause,
          }),
      }),
  };
}
