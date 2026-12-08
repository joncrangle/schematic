import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  scheduledStopKey,
  type ScheduledStopLookup,
  type ScheduledStopRequest,
  type ScheduledStopTime,
} from "~/domain/surface/scheduledStopTimes";
import {
  ScheduleArtifactSchema,
  ScheduleCatalogSchema,
  scheduleAssetPath,
  scheduleBucket,
  gtfsSeconds,
  dateId,
  serviceDate,
  serviceRunsOn,
  type ScheduleVariant,
  type ScheduleCatalog,
} from "./artifacts";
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
/**
 * Shards one lookup may fetch that are not already held. Each fetch is a platform
 * subrequest, and a Workers Free invocation also spends them on the feed reads and
 * the topology queries, so a board spread over many shards loads across several
 * refreshes. Held shards cost nothing and are always read.
 */
const MAX_NEW_SHARD_READS = 8;
/** A call this near its matched time belongs to that trip's service day, even past midnight. */
const MATCHED_CALL_REACH_MS = 6 * 3600000;

function localDateId(time: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(time)
    .replaceAll("-", "");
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

function frequencyOffset(
  variant: ScheduleVariant,
  request: ScheduledStopRequest,
): number | undefined {
  if (!variant.frequencies.length) return 0;
  const start = request.startTime ? gtfsSeconds(request.startTime) : undefined;
  const first = variant.calls[0]?.[3] ?? variant.calls[0]?.[2];
  if (start === undefined || first === undefined || first === null) return undefined;
  return variant.frequencies.some(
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
        const day = serviceDate(today)!;
        day.setUTCDate(day.getUTCDate() - 1);
        const defaults = [today, dateId(day)];
        // Every raw route behind a request votes, so only a single active call resolves it.
        const found = new Map<string, (ScheduledStopTime & { boardable?: true })[]>();
        // Group reads so one feed cannot start an unbounded number of asset operations.
        const groups = new Map<
          string,
          {
            ref: { hash: string; bytes: number };
            route: string;
            bucket: number;
            requests: ScheduledStopRequest[];
          }
        >();
        // A repeated request would count its own call twice and read as ambiguous.
        for (const request of new Map(requests.map((r) => [scheduledStopKey(r), r])).values()) {
          for (const route of rawRouteIds(agency, request.routeId)) {
            const refs = agency.routes[route];
            if (!refs?.length) continue;
            const bucket = scheduleBucket(request.tripId, refs.length),
              ref = refs[bucket],
              path = scheduleAssetPath(agencyId, ref.hash);
            const group = groups.get(path) ?? {
              ref,
              route,
              bucket,
              requests: [] as ScheduledStopRequest[],
            };
            group.requests.push(request);
            groups.set(path, group);
          }
        }
        const wanted = [...groups.entries()];
        // Asset binding reads share the internal-services budget, separate from upstream HTTP fetches.
        if (wanted.length > 256) throw new Error("Static schedule request exceeds shard budget");
        const held = wanted.filter(([path]) => options.cache.has(path));
        const fresh = wanted.filter(([path]) => !options.cache.has(path));
        const pending = [...held, ...fresh.slice(0, MAX_NEW_SHARD_READS)];
        const deferred = fresh.length - Math.min(fresh.length, MAX_NEW_SHARD_READS);
        await Promise.all(
          Array.from({ length: Math.min(4, pending.length) }, async () => {
            while (pending.length) {
              const [path, group] = pending.pop()!;
              const data = await options.cache.load(path, group.ref, (value) => {
                const artifact = Schema.decodeUnknownSync(ScheduleArtifactSchema)(value);
                if (
                  artifact.agencyId !== agencyId ||
                  artifact.routeId !== group.route ||
                  artifact.bucket !== group.bucket
                )
                  throw new Error("Static schedule scope mismatch");
                return artifact;
              });
              for (const request of group.requests) {
                const key = scheduledStopKey(request);
                const matches = found.get(key) ?? [];
                found.set(key, matches);
                for (const variant of Object.hasOwn(data.trips, request.tripId)
                  ? data.trips[request.tripId]
                  : []) {
                  const offset = frequencyOffset(variant, request);
                  if (offset === undefined) continue;
                  const call = variant.calls.find(
                    (c) =>
                      c[0] === request.stopSequence && (!request.stopId || c[1] === request.stopId),
                  );
                  if (!call) continue;
                  for (const date of request.startDate ? [request.startDate] : defaults) {
                    if (
                      !data.services[variant.service] ||
                      !serviceRunsOn(data.services[variant.service], date)
                    )
                      continue;
                    const epoch = epochOf(date);
                    const arrivalTime =
                      call[2] === null ? undefined : epoch + (call[2] + offset) * 1000;
                    const departureTime =
                      call[3] === null ? undefined : epoch + (call[3] + offset) * 1000;
                    const first = variant.calls[0]![3] ?? variant.calls[0]![2];
                    if (
                      !request.startDate &&
                      Math.abs((departureTime ?? arrivalTime ?? 0) - now()) > 12 * 3600000
                    )
                      continue;
                    matches.push({
                      stopId: call[1],
                      // A drop-off-only call offers no departure, but still places the trip's start.
                      ...(call[4] ? { arrivalTime, departureTime, boardable: true } : {}),
                      ...(first === null ? {} : { tripStartTime: epoch + (first + offset) * 1000 }),
                    });
                  }
                }
              }
            }
          }),
        );
        // A partial comparison would pass timetable repeats off as live, so fail and finish loading next time.
        if (deferred > 0) throw new Error("Static schedule shards are still loading");
        return new Map(
          [...found].flatMap(([key, matches]) => {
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
    return Object.assign(lookup, {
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
