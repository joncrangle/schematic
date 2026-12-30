import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  scheduledStopKey,
  type ScheduledCall,
  type ScheduledStopLookup,
  type ScheduledStopRequest,
  type ScheduledStopTime,
  type ScheduledTrip,
} from "~/domain/surface/scheduledStopTimes";
import {
  MAX_NEW_PACK_READS,
  ScheduleCatalogSchema,
  scheduleAssetPath,
  scheduleBucket,
  gtfsSeconds,
  dateId,
  runsOnCalendars,
  serviceDate,
  serviceRunsOn,
  type ScheduleCatalog,
} from "./artifacts";
import { readSchedulePack, type PackCall, type PackTiming, type PackVariant } from "./pack";
import type { VersionedAssetCache } from "../../staticAssets/versionedAssetCache";

/** GTFS service-day seconds use local noon minus twelve hours, including DST days. */
function serviceEpoch(id: string, timezone: string): number {
  const utc = serviceDate(id);
  if (!utc) throw new Error("Invalid service date");
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  let noon = utc.getTime();
  for (let i = 0; i < 3; i++) {
    const parts = Object.fromEntries(formatter.formatToParts(noon).map((p) => [p.type, p.value]));
    const local = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    noon += utc.getTime() - local;
  }
  return noon - 12 * 3600000;
}
/** A call this near its matched time belongs to that trip's service day, even past midnight. */
const MATCHED_CALL_REACH_MS = 6 * 3600000;

/** How many boards' timetabled calls to hold, since a busy one is read again within seconds. */
const MAX_KEPT_BOARDS = 16;

/** A cron run shares its subrequests, so an agency with more packs loads them over several runs. */
const MAX_NEW_PACK_READS_FOR_DAYS = 4;

/** Every board reads today's date, and building a formatter costs far more than using one. */
const dateFormats = new Map<string, Intl.DateTimeFormat>();

function localDateId(time: number, timezone: string): string {
  let format = dateFormats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dateFormats.set(timezone, format);
  }
  return format.format(time).replaceAll("-", "");
}

function localMidnight(id: string, timezone: string): number {
  const epoch = serviceEpoch(id, timezone);
  // Noon minus twelve hours is an hour off midnight on the days the clocks change.
  const hour = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    hourCycle: "h23",
  }).format(epoch);
  return epoch + (hour === "23" ? 3600000 : hour === "01" ? -3600000 : 0);
}

/** The instants the published dates span, resolved once rather than for every call. */
function publishedWindow(dates: { from: string; to: string }, timezone: string) {
  const after = serviceDate(dates.to)!;
  after.setUTCDate(after.getUTCDate() + 1);
  return {
    first: localMidnight(dates.from, timezone),
    end: localMidnight(dateId(after), timezone),
  };
}

/**
 * The call a request names. Some feeds number a stop differently from the timetable, so a sequence
 * the trip doesn't have falls back to the stop, when the trip calls there only once.
 */
function requestedCall(calls: readonly PackCall[], { stopId, stopSequence }: ScheduledStopRequest) {
  const numbered = calls.find((call) => call.sequence === stopSequence);
  if (numbered) return !stopId || numbered.stopId === stopId ? numbered : undefined;
  const atStop = calls.filter((call) => call.stopId === stopId);
  return atStop.length === 1 ? atStop[0] : undefined;
}

function frequencyOffset(variant: PackVariant, request: ScheduledStopRequest): number | undefined {
  const { frequencies, first: relative } = variant.timing;
  if (!frequencies.length) return 0;
  const start = request.startTime ? gtfsSeconds(request.startTime) : undefined;
  if (start === undefined || relative === null) return undefined;
  const first = variant.base + relative;
  return frequencies.some(
    ([from, to, step, exact]) =>
      start >= from && start < to && (!exact || (start - from) % step === 0),
  )
    ? start - first
    : undefined;
}
/** A feed names a route by its raw GTFS id or by a topology id covering several raw ones. */
function rawRouteIds(
  agency: ScheduleCatalog["agencies"][string],
  routeId: string,
): readonly string[] {
  const aliases = agency.routeAliases;
  const raw = aliases && Object.hasOwn(aliases, routeId) ? aliases[routeId] : [];
  return Object.hasOwn(agency.routes, routeId) ? [routeId, ...raw] : raw;
}

export function createStaticScheduleResolver(options: {
  catalog: unknown;
  cache: VersionedAssetCache;
}): (agencyId: string, timezone: string, now: () => number) => ScheduledStopLookup {
  const catalog = Schema.decodeUnknownSync(ScheduleCatalogSchema)(options.catalog);
  const windows = new Map<string, ReturnType<typeof publishedWindow>>();
  const boards = new Map<string, readonly ScheduledCall[]>();
  return (agencyId, timezone, now) => {
    // Whole trips resolve many calls on one date, and each epoch costs several formatter passes.
    const epochs = new Map<string, number>();
    const epochOf = (date: string) => {
      const epoch = epochs.get(date) ?? serviceEpoch(date, timezone);
      epochs.set(date, epoch);
      return epoch;
    };
    const lookup: ScheduledStopLookup = (requests) =>
      Effect.tryPromise(async () => {
        const agency = catalog.agencies[agencyId];
        if (!agency) throw new Error("Static schedule generation missing");
        const today = localDateId(now(), timezone);
        // Before midnight an undated trip can already be tomorrow's; the 12-hour window picks the day.
        const defaults = [0, -1, 1].map((offset) => {
          const day = serviceDate(today)!;
          day.setUTCDate(day.getUTCDate() + offset);
          return dateId(day);
        });
        // Every raw route behind a request votes, so only a single active call resolves it.
        const found = new Map<string, (ScheduledStopTime & { boardable?: true })[]>();
        // Calls on a date the calendar removed, used only when nothing else holds the request.
        const removed = new Map<string, (ScheduledStopTime & { boardable?: true })[]>();
        // Group reads by pack, so each asset is read once however many routes and trips it serves.
        const groups = new Map<
          string,
          {
            ref: { hash: string; bytes: number };
            scopes: Map<string, { route: string; bucket: number; count: number }>;
            requests: { request: ScheduledStopRequest; route: string }[];
          }
        >();
        // A repeated request would count its own call twice and read as ambiguous.
        for (const request of new Map(requests.map((r) => [scheduledStopKey(r), r])).values()) {
          for (const route of rawRouteIds(agency, request.routeId)) {
            const buckets = agency.routes[route];
            if (!buckets?.length) continue;
            const bucket = scheduleBucket(request.tripId, buckets.length),
              ref = agency.packs[buckets[bucket]];
            if (!ref) throw new Error("Static schedule scope mismatch");
            const path = scheduleAssetPath(agencyId, ref.hash);
            const group = groups.get(path) ?? {
              ref,
              scopes: new Map<string, { route: string; bucket: number; count: number }>(),
              requests: [] as { request: ScheduledStopRequest; route: string }[],
            };
            group.scopes.set(`${route}\0${bucket}`, { route, bucket, count: buckets.length });
            group.requests.push({ request, route });
            groups.set(path, group);
          }
        }
        const wanted = [...groups.entries()];
        const held = wanted.filter(([path]) => options.cache.has(path));
        const fresh = wanted.filter(([path]) => !options.cache.has(path));
        // The read lanes pop from the end, so held packs are touched before new loads can evict them.
        const pending = [...fresh.slice(0, MAX_NEW_PACK_READS), ...held];
        const deferred = fresh.length - Math.min(fresh.length, MAX_NEW_PACK_READS);
        await Promise.all(
          Array.from({ length: Math.min(4, pending.length) }, async () => {
            while (pending.length) {
              const [path, group] = pending.pop()!;
              const data = await options.cache.load(path, group.ref, (value) => {
                const pack = readSchedulePack(value, agencyId);
                for (const { route, bucket, count } of group.scopes.values())
                  if (!pack.has(route, bucket, count))
                    throw new Error("Static schedule scope mismatch");
                return pack;
              });
              for (const { request, route } of group.requests) {
                const key = scheduledStopKey(request);
                const matches = found.get(key) ?? [];
                found.set(key, matches);
                const fallbacks = removed.get(key) ?? [];
                removed.set(key, fallbacks);
                for (const variant of data.variants(route, request.tripId)) {
                  const offset = frequencyOffset(variant, request);
                  if (offset === undefined) continue;
                  const call = requestedCall(variant.timing.calls, request);
                  if (!call) continue;
                  const { first } = variant.timing;
                  const shifted = (time: number) => (variant.base + time + offset) * 1000;
                  for (const date of request.startDate ? [request.startDate] : defaults) {
                    const runs = serviceRunsOn(variant.calendar, date);
                    if (
                      !runs &&
                      !(
                        request.ignoreCalendarRemovals &&
                        serviceRunsOn({ ...variant.calendar, exceptions: {} }, date)
                      )
                    )
                      continue;
                    const epoch = epochOf(date);
                    const arrivalTime =
                      call.arrival === null ? undefined : epoch + shifted(call.arrival);
                    const departureTime =
                      call.departure === null ? undefined : epoch + shifted(call.departure);
                    if (
                      !request.startDate &&
                      Math.abs((departureTime ?? arrivalTime ?? 0) - now()) > 12 * 3600000
                    )
                      continue;
                    (runs ? matches : fallbacks).push({
                      stopId: call.stopId,
                      // A drop-off-only call offers no departure, but still places the trip's start.
                      ...(call.pickup ? { arrivalTime, departureTime, boardable: true } : {}),
                      ...(first === null ? {} : { tripStartTime: epoch + shifted(first) }),
                    });
                  }
                }
              }
            }
          }),
        );
        // A partial comparison would pass timetable repeats off as live, so fail and finish loading next time.
        if (deferred > 0) throw new Error("Static schedule packs are still loading");
        return new Map(
          [...found].flatMap(([key, running]) => {
            const matches = running.length ? running : (removed.get(key) ?? []);
            const boardable = matches.filter((match) => match.boardable);
            const candidates = boardable.length ? boardable : matches;
            if (candidates.length !== 1) return [];
            const { boardable: _, ...time } = candidates[0]!;
            return [[key, time] as const];
          }),
        );
      }).pipe(
        // Keep the cause readable in logs rather than the generic wrapper message.
        Effect.mapError((error) => (error.cause instanceof Error ? error.cause : error)),
      );
    /** Visits every scheduled run of the routes on today's and yesterday's service days. */
    const eachRun = async (
      routeIds: readonly string[],
      visit: (
        routeId: string,
        tripId: string,
        startsAt: number,
        timing: PackTiming,
        day: Pick<ScheduledTrip, "serviceDate" | "baseSeconds" | "isRemoved">,
      ) => void,
      ignoreCalendarRemovals?: true,
    ) => {
      const agency = catalog.agencies[agencyId];
      if (!agency) throw new Error("Static schedule generation missing");
      const today = localDateId(now(), timezone);
      const day = serviceDate(today)!;
      day.setUTCDate(day.getUTCDate() - 1);
      const dates = [today, dateId(day)];
      const scopes = new Map<number, Map<string, string>>();
      for (const routeId of routeIds)
        for (const route of rawRouteIds(agency, routeId))
          for (const pack of agency.routes[route] ?? []) {
            const routes = scopes.get(pack) ?? new Map<string, string>();
            routes.set(route, routeId);
            scopes.set(pack, routes);
          }
      const packs = [...scopes].map(([index, routes]) => {
        const ref = agency.packs[index];
        if (!ref) throw new Error("Static schedule scope mismatch");
        return { ref, routes, path: scheduleAssetPath(agencyId, ref.hash) };
      });
      if (packs.filter(({ path }) => !options.cache.has(path)).length > MAX_NEW_PACK_READS)
        throw new Error("Static schedule packs exceed one read's budget");
      for (const { ref, routes, path } of packs) {
        const data = await options.cache.load(path, ref, (value) =>
          readSchedulePack(value, agencyId),
        );
        for (const [route, routeId] of routes)
          for (const tripId of new Set(data.tripIds(route)))
            for (const { calendar, base, timing } of data.variants(route, tripId)) {
              if (timing.frequencies.length) continue;
              for (const date of dates) {
                const runs = serviceRunsOn(calendar, date);
                if (
                  runs ||
                  (ignoreCalendarRemovals && serviceRunsOn({ ...calendar, exceptions: {} }, date))
                )
                  visit(routeId, tripId, epochOf(date) + base * 1000, timing, {
                    serviceDate: date,
                    baseSeconds: base,
                    ...(runs ? {} : { isRemoved: true }),
                  });
              }
            }
      }
    };
    const callsAt = (routeIds: readonly string[], stopIds: ReadonlySet<string>) =>
      Effect.tryPromise(async () => {
        const key = JSON.stringify([
          agencyId,
          localDateId(now(), timezone),
          [...routeIds].sort(),
          [...stopIds].sort(),
        ]);
        let calls = boards.get(key);
        if (!calls) {
          const found: ScheduledCall[] = [];
          await eachRun(routeIds, (routeId, tripId, startsAt, timing) =>
            timing.calls.forEach((call, index) => {
              const seconds = call.departure ?? call.arrival;
              if (seconds === null || !stopIds.has(call.stopId)) return;
              found.push({
                tripId,
                routeId,
                stopId: call.stopId,
                stopSequence: call.sequence,
                time: startsAt + seconds * 1000,
                first: index === 0,
                boardable: call.pickup && index < timing.calls.length - 1,
              });
            }),
          );
          calls = found;
          if (boards.size >= MAX_KEPT_BOARDS) boards.delete(boards.keys().next().value!);
          boards.set(key, calls);
        }
        return calls.filter(({ time }) => Math.abs(time - now()) <= 12 * 3600000);
      }).pipe(Effect.mapError((error) => (error.cause instanceof Error ? error.cause : error)));
    const tripsBetween: ScheduledStopLookup["tripsBetween"] = (routeIds, from, to, ignore) =>
      Effect.tryPromise(async () => {
        const trips: ScheduledTrip[] = [];
        await eachRun(
          routeIds,
          (routeId, tripId, startsAt, { calls, first }, day) => {
            const end = calls.at(-1);
            const last = end?.arrival ?? end?.departure;
            if (first === null || last == null) return;
            if (startsAt + first * 1000 <= to && startsAt + last * 1000 >= from)
              trips.push({ tripId, routeId, startsAt, ...day, calls });
          },
          ignore,
        );
        return trips;
      }).pipe(Effect.mapError((error) => (error.cause instanceof Error ? error.cause : error)));
    const stopsByTrip: ScheduledStopLookup["stopsByTrip"] = (trips) =>
      Effect.tryPromise(async () => {
        const agency = catalog.agencies[agencyId];
        if (!agency) throw new Error("Static schedule generation missing");
        const wanted = new Map<number, { route: string; tripId: string }[]>();
        for (const { tripId, routeId } of trips)
          for (const route of rawRouteIds(agency, routeId)) {
            const buckets = agency.routes[route];
            if (!buckets?.length) continue;
            const pack = buckets[scheduleBucket(tripId, buckets.length)]!;
            const group = wanted.get(pack);
            if (group) group.push({ route, tripId });
            else wanted.set(pack, [{ route, tripId }]);
          }
        const packs = [...wanted].map(([index, group]) => {
          const ref = agency.packs[index];
          if (!ref) throw new Error("Static schedule scope mismatch");
          return { ref, group, path: scheduleAssetPath(agencyId, ref.hash) };
        });
        if (packs.filter(({ path }) => !options.cache.has(path)).length > MAX_NEW_PACK_READS)
          throw new Error("Static schedule packs exceed one read's budget");
        const stops = new Map<string, Map<number, string>>();
        for (const { ref, group, path } of packs) {
          const data = await options.cache.load(path, ref, (value) =>
            readSchedulePack(value, agencyId),
          );
          for (const { route, tripId } of group) {
            const variants = data.variants(route, tripId);
            // Variants that keep the same stops usually share one list of calls.
            const lists = new Set(variants.map(({ timing }) => timing.calls));
            for (const calls of lists) {
              const known = stops.get(tripId);
              const listed = new Map(calls.map(({ sequence, stopId }) => [sequence, stopId]));
              if (!known) stops.set(tripId, listed);
              else
                for (const [sequence, stopId] of known)
                  if (listed.get(sequence) !== stopId) known.delete(sequence);
            }
          }
        }
        return stops;
      }).pipe(Effect.mapError((error) => (error.cause instanceof Error ? error.cause : error)));
    const routeDays: ScheduledStopLookup["routeDays"] = () =>
      Effect.tryPromise(async () => {
        const agency = catalog.agencies[agencyId];
        if (!agency) throw new Error("Static schedule generation missing");
        const refs = agency.packs.map((ref) => ({
          ref,
          path: scheduleAssetPath(agencyId, ref.hash),
        }));
        const fresh = refs.filter(({ path }) => !options.cache.has(path));
        const isPartial = fresh.length > MAX_NEW_PACK_READS_FOR_DAYS;
        const packs = await Promise.all(
          (isPartial ? fresh.slice(0, MAX_NEW_PACK_READS_FOR_DAYS) : refs).map(({ ref, path }) =>
            options.cache.load(path, ref, (value) => readSchedulePack(value, agencyId)),
          ),
        );
        if (isPartial) throw new Error("Static schedule packs are still loading");
        const calendarsOf = (route: string) => packs.flatMap((pack) => pack.calendars(route));
        return new Map(
          [...Object.keys(agency.routes), ...Object.keys(agency.routeAliases ?? {})].map((id) => [
            id,
            runsOnCalendars(rawRouteIds(agency, id).flatMap(calendarsOf)),
          ]),
        );
      }).pipe(Effect.mapError((error) => (error.cause instanceof Error ? error.cause : error)));
    return Object.assign(lookup, {
      callsAt,
      routeDays,
      stopsByTrip,
      routeIdAliases: () =>
        Object.fromEntries(
          Object.entries(catalog.agencies[agencyId]?.routeAliases ?? {}).flatMap(([id, raw]) =>
            raw.map((rawId) => [rawId, id] as const),
          ),
        ),
      tripsBetween,
      coversServiceDate: (time: number, startDate?: string, scheduledTime?: number) => {
        const dates = catalog.agencies[agencyId]?.serviceDates;
        if (!dates) return false;
        if (startDate && serviceDate(startDate))
          return startDate >= dates.from && startDate <= dates.to;
        const key = `${agencyId} ${timezone}`;
        const window = windows.get(key) ?? publishedWindow(dates, timezone);
        windows.set(key, window);
        if (time < window.first) return false;
        // An undated call past the last date still belongs to it when its trip matched nearby.
        return (
          time < window.end ||
          (scheduledTime !== undefined && Math.abs(time - scheduledTime) <= MATCHED_CALL_REACH_MS)
        );
      },
    });
  };
}
