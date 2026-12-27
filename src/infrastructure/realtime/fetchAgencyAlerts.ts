import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RouteNameLookup, SourceAgencyScopeLookup } from "~/domain/surface/boarding";
import type { HostConcurrencyLimiter } from "~/infrastructure/http/hostConcurrency";

import type {
  AgencyManifest,
  AgencySnapshot,
  AlertSource,
  SchematicStationIndexEntry,
} from "~/agencies/types";
import { ServerAgencySnapshotSchema } from "~/domain/serverSnapshotSchema";
import { PLACEHOLDER_ALERT_TITLE } from "~/domain/alerts/placeholderTitle";
import { manifestClosures } from "~/domain/alerts/manifestClosures";
import {
  isListedOutage,
  isUnplacedOutage,
  listsOutages,
  readsPartly,
} from "~/domain/alerts/listedOutages";
import { stableAlertFallbackId } from "~/domain/alerts/stableAlertId";
import { foldTripStopCopies } from "~/domain/alerts/tripStopCopies";
import { normalizedNoticeText } from "~/domain/alerts/noticeText";
import {
  ADVISORY_BOARD_NAMESPACE,
  alertImpact,
  deduplicateDecodedAlerts,
  interpretSnapshot,
  type InterpretationSchematic,
} from "~/domain/interpretSnapshot";
import { omitRepublishedNotices } from "./republishedNotices";
import { withSharedReading } from "~/domain/alerts/riderWording";
import { DEFAULT_UI_LOCALE, normalizeLocale, type UiLocale } from "~/domain/locale";
import { noticePartialLoss } from "~/domain/alerts/frenchPartialLoss";
import { readableNotice, withStatedStarts } from "~/domain/alerts/postedDay";
import { runModes, stoppedModes } from "~/domain/alerts/wholeServiceStop";
import { isAlertSourceActive } from "./alertSourceActivity";
import { selectAlertSourcesForLocale } from "./alertSourceSelection";
import { DecodedFeedSchema, type DecodedFeed, type GenericAlert } from "./gtfsRealtimeDecoder";
import {
  DEFAULT_FETCH_ATTEMPTS,
  DEFAULT_FETCH_RETRY_DELAY_MS,
  isRetryableFeedStatus,
  fetchDecodedFeeds,
  type ConditionalGetStore,
  conditionalCacheKey,
} from "./fetchDecodedFeeds";
import {
  alertError,
  alertFeedAdapters,
  AlertFetchError,
  combineAlertFeeds,
  readsEmptyAsStale,
  type AlertFeedContext,
} from "./alertFeedAdapters";
import { detectHostingTarget, type HostingTarget } from "~/infrastructure/env/hostingTarget";
import { onlyUnlistedRoutes } from "~/domain/alerts/unlistedRoutes";
import type { TripRouteLookup } from "~/domain/surface/boarding";
import type { RequestScopedEffectCache } from "~/domain/requestScopedEffectCache";
import { AlertIdentityUnavailable } from "~/infrastructure/alerts/staticAlertIdentities";
import { TMIX_MAX_SUBREQUESTS } from "./tmix/tmixRealtimeSource";
import { logger } from "~/infrastructure/logging/logger";

export { AlertFetchError, alertError };

export interface FetchAgencyAlertsOptions {
  readonly sourceAgencyIds?: readonly string[];
  readonly includedRouteIds?: readonly string[];
  readonly excludedRouteIds?: readonly string[];
  readonly getSourceAgencyScope?: import("~/domain/surface/boarding").SourceAgencyScopeLookup;
  readonly identityGeneration?: string;
  /** Every seeded route, read only when a notice stops one mode of several. */
  readonly getRouteNames?: RouteNameLookup;
  readonly agencyId: string;
  readonly sources: readonly AlertSource[];
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly timeZone: string;
  readonly manifest?: Pick<AgencyManifest, "alertInterpretation"> &
    Partial<
      Pick<
        AgencyManifest,
        "locale" | "name" | "shortName" | "modes" | "jurisdiction" | "routeInterpretation"
      >
    >;
  /** Rider locale is validated at this public Core boundary. */
  readonly locale?: unknown;
  readonly stationIndex?: readonly SchematicStationIndexEntry[];
  readonly schematic?: InterpretationSchematic;
  readonly getSecret?: (name: string) => string | undefined;
  readonly devProxyOrigin?: string;
  /** Resolves the route of a trip an alert names, from the seeded trips. */
  readonly getRoutesForTrips?: TripRouteLookup;
  readonly hostingTarget?: HostingTarget;
  /**
   * Overrides the conditional-fetch cache. Tests inject a fake; production
   * resolves `caches.default` on Cloudflare and nothing elsewhere.
   */
  readonly conditionalCache?: Cache;
  /** Shares per-request AnyRide polls with the realtime source. */
  readonly requestCache?: RequestScopedEffectCache;
  /** Shares per-host request slots with other agencies polled in the same cycle. */
  readonly hostLimiter?: HostConcurrencyLimiter;
  /**
   * Show an unreadable page's last good notices, and the outage lists no push needs. Only for
   * riders: push evaluation never sets it.
   */
  readonly keepFailedPages?: boolean;
  /** Reaches every data centre, for sources declaring `sharedLastGood`. */
  readonly sharedReads?: import("~/domain/surface/sharedStationReads").SharedStationReads;
  /** Workers poll these types; other types reuse a recent observation or fetch on a miss. */
  readonly sourceTypes?: readonly AlertSource["type"][];
}

/**
 * Deep alert-source module: fetches every configured source, dispatches each
 * source to its Core parser, preserves successful partial results as stale,
 * and ports the combined feed through the canonical alert interpreter.
 */
export function fetchAgencyAlerts(
  given: FetchAgencyAlertsOptions,
): Effect.Effect<AgencySnapshot, AlertFetchError> {
  const { options, lookupFailed } = watchLookups(given);
  const hostingTarget = options.hostingTarget ?? detectHostingTarget();
  const agencyLocale = options.manifest?.locale ?? DEFAULT_UI_LOCALE;
  const locale = normalizeLocale(options.locale, normalizeLocale(agencyLocale));
  const runtimeSources = options.sources.filter(
    (source) =>
      source.enabled !== false && (!source.runtimes || source.runtimes.includes(hostingTarget)),
  );
  const activeSourceCandidates = runtimeSources.filter((source) =>
    isAlertSourceActive(source, hostingTarget, options.getSecret),
  );
  const selectedSources = selectAlertSourcesForLocale(activeSourceCandidates, locale, agencyLocale);
  const activeSources = options.keepFailedPages
    ? selectedSources
    : selectedSources.filter((source) => !listsOutages(source));
  const missingRequiredSource = runtimeSources.some((source) => {
    if (
      source.requiredForCompleteness !== true ||
      isAlertSourceActive(source, hostingTarget, options.getSecret)
    ) {
      return false;
    }
    if (!source.languageGroup) return true;

    const selectedGroup = activeSources.filter(
      (candidate) => candidate.languageGroup === source.languageGroup,
    );
    if (selectedGroup.length === 0) return true;
    const selectedLanguage = canonicalSourceLanguage(selectedGroup[0]!.language);
    return canonicalSourceLanguage(source.language) === selectedLanguage;
  });

  if (activeSources.length === 0) {
    const now = options.now();
    return validateAgencySnapshot(options, {
      agencyId: options.agencyId,
      generatedAt: now,
      // No notice was read, so a closure the manifest records shows beside "unavailable".
      freshness: "unavailable",
      alerts: interpretSnapshot(combineAlertFeeds([]), {
        agencyId: options.agencyId,
        now,
        timeZone: options.timeZone,
        manifest: options.manifest,
        locale,
      }).alerts,
    });
  }

  return Effect.gen(function* () {
    const ctx = alertFeedContext(options, hostingTarget, lookupFailed);
    const anyRideStopBudgets = allocateAnyRideStopBudgets(activeSources);
    const results = yield* Effect.all(
      activeSources.map((source, index) =>
        alertFeedAdapters[source.type](
          source,
          anyRideStopBudgets[index] === undefined
            ? ctx
            : { ...ctx, anyRideStopBudget: anyRideStopBudgets[index] },
        ).pipe(
          Effect.map((feed) => (source.type === "gtfs-rt" ? feed : withStatedStarts(feed))),
          Effect.map((feed) => ({
            status: "fulfilled" as const,
            value: markSourceCoverage(
              {
                ...feed,
                alerts: feed.alerts.map((alert) => withSharedReading(alert, agencyLocale, locale)),
              },
              source,
              options,
            ),
            source,
          })),
          Effect.catch((reason) =>
            Effect.sync(() => {
              logger.warn(`${options.agencyId} alert source failed`, {
                agencyId: options.agencyId,
                sourceType: source.type,
                ...alertFailureMetadata(reason),
              });
              return { status: "rejected" as const, reason, source };
            }),
          ),
        ),
      ),
      // One agency's sources share the invocation's connection budget with
      // every other agency's. Two at a time keeps a many-sourced agency from
      // crowding out the rest on Workers; self-hosted keeps today's fanout.
      { concurrency: hostingTarget === "cloudflare" ? 2 : "unbounded" },
    );
    const successful = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    // Push evaluation always interprets afresh.
    const reading = options.keepFailedPages
      ? yield* Effect.promise(() => readingIdentity(options, results))
      : undefined;
    const known = reading && readings.get(options.sources)?.get(locale);
    if (known && known.identity === reading) {
      const { timestamp } = combineAlertFeeds(successful).header;
      return {
        ...known.snapshot,
        generatedAt: options.now(),
        sourceUpdatedAt: known.snapshot.sourceUpdatedAt === undefined ? undefined : timestamp,
      };
    }
    // An outage list says nothing of service, so alone it leaves the last snapshot in place.
    const isUnread = results.every(
      (result) => result.status === "rejected" || listsOutages(result.source),
    );
    const recordedClosures = manifestClosures(
      options.manifest?.alertInterpretation?.statedClosures,
      options.timeZone,
      options.now(),
    );
    // A closure the manifest records still shows when no source loads.
    if (isUnread && recordedClosures.length === 0) {
      const failure = results.find((result) => result.status === "rejected");
      return yield* Effect.fail(
        failure?.reason ??
          alertError(options, "alerts", `No alert sources available for ${options.agencyId}`),
      );
    }

    const now = options.now();
    const republishes = (source: AlertSource) =>
      source.type === "web" && source.omitRepublishedNotices === true;
    const originals = results.flatMap((result) =>
      result.status === "fulfilled" && !republishes(result.source) ? result.value.alerts : [],
    );
    const impactOf = (alert: (typeof originals)[number]) =>
      alertImpact(alert, {
        agencyId: options.agencyId,
        now,
        manifest: options.manifest,
        stationIndex: options.stationIndex,
      });
    const replacedIds = new Map<(typeof originals)[number], string[]>();
    const feeds = results.flatMap((result) => {
      if (result.status !== "fulfilled") return [];
      if (!republishes(result.source)) return [result.value];
      const alerts = omitRepublishedNotices(
        result.value.alerts,
        originals,
        impactOf,
        now,
        options.manifest?.alertInterpretation?.openEndedEndTimestamp,
        (notice, copy) => replacedIds.set(copy, [...(replacedIds.get(copy) ?? []), notice.id]),
      );
      return [{ ...result.value, alerts }];
    });
    let combined = combineAlertFeeds(
      feeds.map((feed) => ({
        ...feed,
        alerts: feed.alerts.map((alert) => {
          const ids = replacedIds.get(alert);
          return ids ? { ...alert, mergedAlertIds: ids } : alert;
        }),
      })),
    );
    let stopScopeUnresolved = false;
    let staticScope: Effect.Success<ReturnType<SourceAgencyScopeLookup>> | undefined;
    let staticScopeRead = false;
    if (
      combined.alerts.some((alert) => alert.targets?.some((target) => target.stopCode)) &&
      options.getSourceAgencyScope
    ) {
      const scope = yield* options
        .getSourceAgencyScope()
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
      staticScope = scope;
      staticScopeRead = true;
      stopScopeUnresolved = scope === undefined;
      combined = {
        ...combined,
        alerts: combined.alerts.map((alert) => {
          const aliases = new Map<string, string>();
          const targets = alert.targets?.map((target) => {
            if (!target.stopCode || !target.stopId) return target;
            const ids = scope?.stopsByCode?.get(target.stopCode);
            const resolved =
              ids?.length === 1 &&
              scope?.stopIds.has(ids[0]) &&
              options.stationIndex?.some(
                (station) => station.id === ids[0] || station.platformIds.includes(ids[0]),
              );
            const stopId = resolved ? ids[0] : target.stopId;
            aliases.set(target.stopId, stopId);
            return { ...target, stopId };
          });
          return {
            ...alert,
            targets,
            affectedStations: alert.affectedStations?.map((stop) => aliases.get(stop) ?? stop),
          };
        }),
      };
    }

    // Every later stage reads each alert, and one notice can come as dozens of per-stop copies.
    combined = {
      ...combined,
      alerts: foldTripStopCopies(combined.alerts, {
        severityOf: (alert) => impactOf(alert).severity,
        stationStopIds: new Set(options.stationIndex?.flatMap((station) => station.platformIds)),
      }),
    };

    const entityOnlyIds = new Set(
      results.flatMap((result) =>
        result.status === "fulfilled" &&
        result.source.type === "gtfs-rt" &&
        result.source.entityOnly
          ? result.value.alerts.map((alert) => alert.id)
          : [],
      ),
    );
    if (entityOnlyIds.size > 0) {
      const reconciled = deduplicateDecodedAlerts(
        combined.alerts,
        options.stationIndex,
        options.schematic,
      );
      combined = {
        ...combined,
        alerts: reconciled.map((alert) => {
          const unresolved =
            entityOnlyIds.has(alert.id) &&
            alert.title === PLACEHOLDER_ALERT_TITLE &&
            !alert.description;
          if (!unresolved) return alert;
          const cancelled = alert.effect === "NO_SERVICE" || alert.effect === 1;
          return {
            ...alert,
            title: cancelled
              ? alert.tripScoped
                ? "Cancelled departures"
                : "Service unavailable"
              : "Service advisory",
            description: cancelled
              ? alert.tripScoped
                ? "The operator reports cancelled departures for the affected trips but has not published further details."
                : "The operator reports a service interruption but has not published further details."
              : "The operator published this service advisory without further details.",
          };
        }),
      };
    }
    const isEmptyOnly = (result: (typeof results)[number]) =>
      result.status === "fulfilled" && result.value.emptyOnly === true;
    // A cleanly read authoritative board is the rider's reference, so a standing-alert
    // feed that is merely empty beside it is expected. Any failure or gap still counts.
    const authorityReadCleanly = results.some(
      (result) =>
        result.status === "fulfilled" &&
        "authoritative" in result.source &&
        result.source.authoritative === true &&
        result.source.coverage !== "partial" &&
        result.value.stale !== true &&
        result.value.partial !== true &&
        result.value.atCapacity !== true &&
        (result.value.droppedEntities ?? 0) === 0,
    );
    // The source answered but not in full, as against giving no current answer.
    const isPartialOnly = (result: (typeof results)[number]) =>
      result.status === "fulfilled" &&
      result.source.coverage !== "partial" &&
      result.value.partial === true &&
      result.value.stale !== true;
    const unread = results.filter(
      (result) =>
        (result.status === "rejected" || result.value.stale === true || isPartialOnly(result)) &&
        !(authorityReadCleanly && isEmptyOnly(result)),
    );
    // A source that opted in only leaves a gap, so the others' notices stay current.
    const supplements = unread.filter(
      ({ source }) => "partialOnFailure" in source && source.partialOnFailure === true,
    );
    // Silence from a list that should never be empty proves no end.
    const holdsNothing = (result: (typeof results)[number]) =>
      isEmptyOnly(result) ||
      (result.status === "fulfilled" &&
        isPartialOnly(result) &&
        result.value.alerts.length === 0 &&
        readsEmptyAsStale(result.source));
    // That silence also only leaves a gap, but only beside a source that can push or read in full.
    const canPush = results.some(
      (result) =>
        result.status === "fulfilled" &&
        (result.source.coverage !== "partial"
          ? !holdsNothing(result) && !(isPartialOnly(result) && result.value.alerts.length === 0)
          : publisherRouteIds(result.source) !== undefined && result.value.alerts.length > 0),
    );
    const emptyGaps = canPush ? unread.filter(holdsNothing) : [];
    // A partly read source holds no push back, so what it did read still pushes.
    const partlyRead = unread.filter((result) => isPartialOnly(result) && !holdsNothing(result));
    const readFailed =
      missingRequiredSource ||
      stopScopeUnresolved ||
      unread.length > supplements.length + emptyGaps.length + partlyRead.length;
    // A full feed counts too, though unlike a partial source its notices still push.
    const declaredPartial = results.some(
      (result) =>
        result.status === "fulfilled" &&
        // An outage list holds every outage, so it leaves no gap in an agency read in full.
        (readsPartly(result.source) || result.value.atCapacity === true),
    );
    // A dropped entity may be the only notice for a line, so it also bars an all-clear.
    const droppedEntities = results.some(
      (result) => result.status === "fulfilled" && (result.value.droppedEntities ?? 0) > 0,
    );
    const readIncomplete =
      declaredPartial ||
      droppedEntities ||
      supplements.length > 0 ||
      emptyGaps.length > 0 ||
      partlyRead.length > 0;
    // An outage proves no absence unless the failed source says the others still do.
    const absenceProvable =
      !isUnread &&
      !droppedEntities &&
      emptyGaps.length === 0 &&
      supplements.every(
        ({ source }) => "retireWhileFailed" in source && source.retireWhileFailed === true,
      );
    // Empty is the only fault: every source answered, and nothing is published.
    const nothingPublished =
      !missingRequiredSource &&
      !readIncomplete &&
      combined.alerts.length === 0 &&
      results.every((result) => result.status === "fulfilled" && readsEmptyAsStale(result.source));
    // A detour's temporary stops are told from an undrawn real stop by the static feed's list.
    const namesStops = combined.alerts.some(
      (alert) =>
        alert.stopScoped !== false &&
        !isListedOutage(alert) &&
        (alert.affectedStations?.length || alert.targets?.some((target) => target.stopId)),
    );
    if (!staticScopeRead && namesStops && options.getSourceAgencyScope) {
      staticScope = yield* options
        .getSourceAgencyScope()
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
    }
    const isDeclared = options.manifest?.alertInterpretation?.datedSentencesTimezone !== undefined;
    const stopsBuses =
      runModes(options.manifest?.modes).length > 1 &&
      combined.alerts.some((alert) =>
        stoppedModes(
          readableNotice(alert, options.manifest, isDeclared).read,
          options.timeZone,
          options.manifest,
          now,
        ).includes("bus"),
      );
    // A French notice may lose only a line, which goes by a name its page has no ID for.
    const losesLines = combined.alerts.some(
      (alert) => (noticePartialLoss(alert)?.lines.length ?? 0) > 0,
    );
    const seededRoutes =
      (stopsBuses || losesLines) && options.getRouteNames
        ? yield* options
            .getRouteNames()
            .pipe(Effect.catch(() => Effect.succeed(new Map<string, string>())))
        : undefined;
    const interpreted = interpretSnapshot(
      // Without a read there is no receipt time, which would hide the alerts as unavailable.
      isUnread ? { ...combined, header: { ...combined.header, timestamp: now } } : combined,
      {
        agencyId: options.agencyId,
        now,
        timeZone: options.timeZone,
        knownStopIds: staticScope?.stopIds,
        knownRouteIds: stopsBuses && seededRoutes ? new Set(seededRoutes.keys()) : undefined,
        seededRouteNames: seededRoutes,
        manifest: options.manifest,
        locale,
        stationIndex: options.stationIndex,
        schematic: options.schematic,
        closedDays: options.sources.some(readsPartly)
          ? {
              outdatedIds: new Set(
                successful.flatMap((feed) => (feed.stale ? feed.alerts.map(({ id }) => id) : [])),
              ),
            }
          : undefined,
        // Riders see failed and incomplete reads alike: advisories may be missing.
        feedIsStale: isUnread || readFailed || readIncomplete,
      },
    );
    const outageIds = new Set(combined.alerts.filter(isListedOutage).map(({ id }) => id));
    const snapshot = isUnread ? { ...interpreted, sourceUpdatedAt: undefined } : interpreted;
    const keptOnly =
      results.every(
        (result) =>
          result.status !== "fulfilled" ||
          result.value.keptOnly === true ||
          listsOutages(result.source),
      ) || undefined;
    const unplaced = snapshot.alerts.filter(
      (alert) =>
        outageIds.has(alert.id) &&
        isUnplacedOutage(alert, {
          stationIndex: options.stationIndex,
          schematicStations: options.schematic?.stations,
        }),
    );
    if (unplaced.length > 0)
      logger.warn(`${options.agencyId} outages whose published station needs mapping`, {
        agencyId: options.agencyId,
        outages: unplaced.map(({ title }) => title),
      });
    const validated = yield* validateAgencySnapshot(
      options,
      !readFailed && snapshot.freshness === "stale"
        ? {
            ...snapshot,
            keptOnly,
            partialRead: true,
            partialCoverage: absenceProvable ? true : undefined,
            emptyBoard: emptyGaps.length > 0 ? true : undefined,
          }
        : nothingPublished
          ? { ...snapshot, emptyBoard: true }
          : { ...snapshot, keptOnly },
    );
    if (reading && !isUnread && !lookupFailed()) {
      const byLocale = readings.get(options.sources) ?? new Map<UiLocale, Reading>();
      readings.set(
        options.sources,
        byLocale.set(locale, { identity: reading, snapshot: validated }),
      );
    }
    return validated;
  });
}

interface Reading {
  readonly identity: string;
  readonly snapshot: AgencySnapshot;
}
/** Each agency's last interpretation per locale, for riders polling an unchanged board. */
const readings = new WeakMap<readonly AlertSource[], Map<UiLocale, Reading>>();

/**
 * Names what an interpretation depends on: the notices, the minute, and which of the times they
 * state have passed within it, so none starts or ends late.
 */
async function readingIdentity(
  { now: clock, identityGeneration, sourceTypes }: FetchAgencyAlertsOptions,
  results: readonly { readonly status: string; readonly value?: DecodedFeed }[],
): Promise<string> {
  const now = clock();
  const minute = Math.floor(now / 60_000);
  // Only whether a feed states a time matters. The time itself moves with every read, as does an
  // undated notice's start, which is taken from it. One still ahead may be a start or end to pass.
  const notices = JSON.stringify(
    results.map(({ value }) => {
      if (!value) return undefined;
      const { timestamp } = value.header;
      const text = JSON.stringify({ ...value, header: timestamp > 0 });
      return timestamp <= now && Math.floor(timestamp / 60_000) === minute
        ? text.replaceAll(String(timestamp), "read")
        : text;
    }),
  );
  const passed = [...notices.matchAll(/(?<!\d)\d{13}(?!\d)/gu)].filter(
    ([time]) => Math.floor(Number(time) / 60_000) === minute && Number(time) <= now,
  );
  const text = JSON.stringify([minute, passed.length, identityGeneration, sourceTypes, notices]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return String.fromCharCode(...new Uint8Array(digest));
}

/** The same options, noting whether a lookup failed that another attempt could answer. */
function watchLookups(options: FetchAgencyAlertsOptions) {
  let failed = false;
  const watched = <A, E>(lookup: Effect.Effect<A, E>) =>
    Effect.tapError(lookup, (reason) =>
      Effect.sync(() => {
        failed ||= !(reason instanceof AlertIdentityUnavailable && reason.isAbsent);
      }),
    );
  const { getRoutesForTrips, getSourceAgencyScope, getRouteNames } = options;
  return {
    lookupFailed: () => failed,
    options: {
      ...options,
      getRoutesForTrips: getRoutesForTrips && ((ids) => watched(getRoutesForTrips(ids))),
      getSourceAgencyScope: getSourceAgencyScope && (() => watched(getSourceAgencyScope())),
      getRouteNames: getRouteNames && (() => watched(getRouteNames())),
    } satisfies FetchAgencyAlertsOptions,
  };
}

/** The manifest alone decides this, whatever the upstream document claims. */
function markSourceCoverage(
  feed: DecodedFeed,
  source: AlertSource,
  options: FetchAgencyAlertsOptions,
): DecodedFeed {
  const routeIds = publisherRouteIds(source);
  // Every BusTime bulletin names its own routes, and `routeStops` lists the routes that were read.
  const readRouteIds =
    source.type === "web" && source.parser === "bustime-text-bulletins" && source.routeStops
      ? Object.keys(source.routeStops)
      : undefined;
  const systemRouteIds = source.type === "json" ? source.systemRouteIds : undefined;
  const notices = advisoryBoardNotices(feed.alerts, source, options.now()).map((alert) => {
    if (!selectsNothing(alert)) return alert;
    // GTFS-RT may have selected the whole agency, which decodes to nothing selected.
    const unlisted = source.type === "gtfs-rt" ? undefined : unlistedRoutesOf(alert, options);
    const stated = unlisted ?? systemRouteIds;
    return stated ? { ...alert, routeIds: stated } : alert;
  });
  const selected = source.type === "gtfs-rt" ? routeIds : readRouteIds;
  if (selected)
    return { ...feed, alerts: notices.map((alert) => asSelectedRoutes(alert, selected)) };
  const partialSourceOnly = source.coverage === "partial" && !routeIds ? true : undefined;
  return {
    ...feed,
    alerts: notices.map((alert) => ({
      ...(routeIds ? asPublisherNotice(alert, routeIds) : alert),
      partialSourceOnly,
      routesFixed: routeIds ? true : undefined,
    })),
  };
}

/** The excluded routes that an unselective notice's words are only about. */
function unlistedRoutesOf(alert: GenericAlert, options: FetchAgencyAlertsOptions) {
  const { excludedRouteIds, stationIndex, schematic, manifest } = options;
  // Without the station index, a listed route of the same number could go unseen.
  if (!excludedRouteIds?.length || !stationIndex?.length) return undefined;
  if (alert.agencyWide || alert.stopScoped || alert.sourceFields?.advisoryBoard) return undefined;
  const { lineIds = [], routeNames = {} } = manifest?.alertInterpretation ?? {};
  return onlyUnlistedRoutes(alert, {
    excludedRouteIds,
    listed: [
      ...lineIds,
      ...Object.entries(routeNames).flatMap(([id, names]) => [id, ...names]),
      ...(schematic?.lines ?? []).flatMap(({ id, name }) => [id, name]),
      ...stationIndex.flatMap(({ lines, departureRouteIds = [] }) => [
        ...lines,
        ...departureRouteIds,
      ]),
    ],
    manifest,
  });
}

const selectsNothing = (alert: GenericAlert) =>
  !alert.routeIds?.length &&
  !alert.lineId &&
  !alert.targets?.length &&
  !alert.affectedStations?.length &&
  !alert.fromStationId &&
  !alert.toStationId &&
  !alert.tripIds?.length &&
  !alert.tripScoped &&
  !alert.unresolvedTrips;

const publisherRouteIds = (source: AlertSource) =>
  source.type === "web" || source.type === "gtfs-rt" ? source.publisherRouteIds : undefined;

/** A notice keeps the listed routes it selects; one selecting no route keeps its whole reach. */
function asSelectedRoutes(alert: GenericAlert, listed: readonly string[]): GenericAlert {
  if (alert.agencyWide || !alert.routeIds?.length) return alert;
  const routeIds = alert.routeIds.filter((routeId) => listed.includes(routeId));
  // Only other routes are selected, and nothing shows this source covers them.
  if (routeIds.length === 0) return { ...alert, partialSourceOnly: true };
  return {
    ...alert,
    routeIds,
    targets: alert.targets?.filter(({ routeId }) => !routeId || routeIds.includes(routeId)),
    routesFixed: true,
  };
}

/** The publisher runs these routes and no others, so nothing it says widens or narrows them. */
function asPublisherNotice(alert: GenericAlert, routeIds: readonly string[]): GenericAlert {
  return {
    ...alert,
    routeIds,
    agencyWide: undefined,
    lineId: undefined,
    fromStationId: undefined,
    toStationId: undefined,
    affectedStations: undefined,
    targets: undefined,
    tripIds: undefined,
    tripScoped: undefined,
    stopScoped: false,
  };
}

function advisoryBoardNotices(
  alerts: readonly GenericAlert[],
  source: AlertSource,
  now: number,
): readonly GenericAlert[] {
  if (source.type === "gtfs-rt" && source.entityList && !source.advisoryBoard)
    return alerts.map((alert) => asListedNotice(alert, source.url));
  if (!("advisoryBoard" in source) || source.advisoryBoard !== true) return alerts;
  if (source.type !== "rss") return alerts.map(asBoardNotice);
  // An RSS date is when an editor published, so a listed item is current whatever it says.
  return mergeSharedIds(alerts).map((alert) =>
    asBoardNotice({
      ...alert,
      // Two boards may reuse one item id, which is only unique within its feed.
      id: stableAlertFallbackId(ADVISORY_BOARD_NAMESPACE, source.url, alert.id),
      startsAt: Math.min(alert.startsAt ?? now, now),
      endsAt: undefined,
      activePeriods: undefined,
      impactPeriods: undefined,
    }),
  );
}

/** A publisher may reuse one id across an article's items, so every distinct text is kept. */
function mergeSharedIds(alerts: readonly GenericAlert[]): GenericAlert[] {
  const items = new Map<string, [GenericAlert, ...GenericAlert[]]>();
  for (const alert of alerts) {
    const shared = items.get(alert.id);
    if (shared) shared.push(alert);
    else items.set(alert.id, [alert]);
  }
  return [...items.values()].map((shared) => {
    const [first] = shared;
    if (shared.length === 1) return first;
    const texts = shared.flatMap((item) => [
      item.title === first.title ? undefined : item.title,
      item.description,
    ]);
    return {
      ...first,
      description: [...new Set(texts.filter(Boolean))].join("\n\n") || undefined,
      // Translation evidence still holds the first item's text alone.
      sourceTranslations: undefined,
    };
  });
}

/**
 * Text, effect and published selectors name a listed notice, and its id follows them.
 * A publisher's row number changes between reads, so it must not repeat a push or
 * announce a recovery. A notice naming no stop was published wider, so its wording
 * may not narrow it, and listed platforms never reduce what it says.
 */
function asListedNotice(alert: GenericAlert, sourceUrl: string): GenericAlert {
  // An operator-wide notice's listed stops bound nothing, so a changed list is no new notice.
  const stops = alert.stopScoped === false ? [] : (alert.affectedStations ?? []);
  const content = [
    normalizedNoticeText(alert.title),
    normalizedNoticeText(alert.description),
    alert.effect ?? "",
    [...(alert.routeIds ?? [])].sort(),
    [...stops].sort(),
    [...(alert.tripIds ?? [])].sort(),
  ];
  // A text id is the publisher's own identity, which an edit keeps.
  const rowNumber = /^\d+$/u.test(alert.id);
  return {
    ...alert,
    id: rowNumber ? stableAlertFallbackId("listed-notice", sourceUrl, content) : alert.id,
    incidentIdentity: { namespace: ADVISORY_BOARD_NAMESPACE, value: JSON.stringify(content) },
    statedImpact: true,
    // Lost service stays severe even when the notice names only trips.
    ...(alert.effect === "NO_SERVICE" ? { tripScoped: undefined } : {}),
    ...(alert.affectedStations?.length ? {} : { stopScoped: false }),
  };
}

/** Drops every bound on a notice and forbids inferring one from its wording. */
function asBoardNotice(alert: GenericAlert): GenericAlert {
  return {
    ...alert,
    // A board's notices share kind, scope and often a header, so id and text name the incident.
    incidentIdentity: {
      namespace: ADVISORY_BOARD_NAMESPACE,
      value: JSON.stringify([alert.id, alert.title, alert.description ?? ""]),
    },
    routeIds: undefined,
    lineId: undefined,
    fromStationId: undefined,
    toStationId: undefined,
    affectedStations: undefined,
    targets: undefined,
    tripIds: undefined,
    tripScoped: undefined,
    stopScoped: false,
    sourceFields: { ...alert.sourceFields, advisoryBoard: true },
  };
}

/** Classify failures without exposing upstream URLs, credentials, or raw error text. */
function alertFailureMetadata(reason: unknown): { failureClass: string; upstreamStatus?: number } {
  let current = reason;
  for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth++) {
    const error = current as {
      _tag?: unknown;
      message?: unknown;
      cause?: unknown;
      status?: unknown;
    };
    if (error._tag === "TransportFailure" && typeof error.status === "number")
      return { failureClass: "upstream-http", upstreamStatus: error.status };
    if (error._tag === "StorageBindingRefusedError") return { failureClass: "storage-binding" };
    if (typeof error.message === "string") {
      if (/no such (?:table|column)|has no column/iu.test(error.message))
        return { failureClass: "storage-schema" };
      if (/D1/iu.test(error.message)) {
        if (/daily/iu.test(error.message) && /limit|quota/iu.test(error.message))
          return { failureClass: "d1-daily-quota" };
        if (/limit|quota/iu.test(error.message)) return { failureClass: "d1-limit" };
        return { failureClass: "d1-error" };
      }
    }
    current = error.cause;
  }
  return { failureClass: "source" };
}

/**
 * Shares the per-invocation AnyRide alert allowance across every selected
 * direct source. Round-robin allocation keeps one source from consuming the
 * whole allowance while preserving the existing single-source ceiling.
 */
function allocateAnyRideStopBudgets(
  sources: readonly AlertSource[],
): readonly (number | undefined)[] {
  const demands = sources.map((source) =>
    source.type === "anyride-messages" && source.relay === undefined
      ? (source.stops?.length ?? 0)
      : 0,
  );
  const budgets = demands.map(() => 0);
  let remaining = TMIX_MAX_SUBREQUESTS;

  while (remaining > 0) {
    let allocated = false;
    for (let index = 0; index < demands.length && remaining > 0; index += 1) {
      if (budgets[index]! >= demands[index]!) continue;
      budgets[index] = budgets[index]! + 1;
      remaining -= 1;
      allocated = true;
    }
    if (!allocated) break;
  }

  return demands.map((demand, index) => (demand > 0 ? budgets[index] : undefined));
}

function canonicalSourceLanguage(language: string | undefined): string | undefined {
  if (!language) return undefined;
  try {
    return Intl.getCanonicalLocales(language)[0];
  } catch {
    return undefined;
  }
}

/** Builds the adapter context: kernel partially applied with transport policy. */
function alertFeedContext(
  options: FetchAgencyAlertsOptions,
  hostingTarget: HostingTarget,
  lookupFailed: () => boolean,
): AlertFeedContext {
  const conditionalStore = resolveConditionalStore(options, hostingTarget);
  return {
    fetch: options.fetch,
    hostLimiter: options.hostLimiter,
    agencyId: options.agencyId,
    locale: normalizeLocale(
      options.locale,
      normalizeLocale(options.manifest?.locale ?? DEFAULT_UI_LOCALE),
    ),
    agencyLocale: options.manifest?.locale ?? DEFAULT_UI_LOCALE,
    now: options.now,
    timeZone: options.timeZone,
    inclusiveEndTimeZone: options.manifest?.alertInterpretation?.inclusiveEndDates
      ? options.timeZone
      : undefined,
    getSecret: options.getSecret,
    devProxyOrigin: options.devProxyOrigin,
    getRoutesForTrips: options.getRoutesForTrips,
    getSourceAgencyScope: options.getSourceAgencyScope,
    identityGeneration: options.identityGeneration,
    routeLineMap: options.manifest?.alertInterpretation?.routeLineMap,
    sourceAgencyIds: options.sourceAgencyIds,
    includedRouteIds: options.includedRouteIds,
    excludedRouteIds: options.excludedRouteIds,
    hostingTarget,
    sourceTypes: options.sourceTypes,
    keepFailedPages: options.keepFailedPages,
    sharedReads: options.sharedReads,
    requestCache: options.requestCache,
    assembled: assembledFeeds(
      conditionalStore ??
        (hostingTarget === "self-hosted" ? { cache: processPages, now: options.now } : undefined),
    ),
    fetchDecoded: (request) => {
      // `attempts` is adapter transport policy, not kernel input: resolve it
      // into the kernel option and keep the request itself kernel-shaped.
      const {
        attempts,
        retriesRefusals,
        maxCacheAgeMs,
        timeoutMs,
        allowLegacyResponseHeaders,
        ...kernelRequest
      } = request;
      // Self-hosted keeps pages only to outlast a failure, so it still reads each one in full.
      const keptPages =
        hostingTarget === "self-hosted" && conditionalStore === undefined && request.onReadFailure
          ? { cache: processPages, now: options.now }
          : undefined;
      const store = conditionalStore ?? keptPages;
      const directLegacyFetch: typeof fetch = async (input, init) => {
        const { fetchLegacyHeaderDocument } = await import("./legacyHeaderFetch");
        return fetchLegacyHeaderDocument(input, init);
      };
      return fetchDecodedFeeds(
        [
          {
            ...kernelRequest,
            alwaysFetch: kernelRequest.alwaysFetch || keptPages !== undefined,
            mapError: (cause) =>
              cause instanceof AlertFetchError
                ? cause
                : alertError(
                    options,
                    request.source,
                    cause instanceof Error ? cause.message : String(cause),
                    cause,
                  ),
          },
        ],
        {
          fetch:
            allowLegacyResponseHeaders &&
            hostingTarget === "self-hosted" &&
            !(options.devProxyOrigin && request.devProxyPrefix)
              ? directLegacyFetch
              : options.fetch,
          getSecret: options.getSecret,
          devProxyOrigin: options.devProxyOrigin,
          attempts:
            hostingTarget === "cloudflare" && !retriesRefusals
              ? 1
              : (attempts ?? DEFAULT_FETCH_ATTEMPTS),
          ...(retriesRefusals
            ? { isRetryable: (status) => status === 400 || isRetryableFeedStatus(status) }
            : {}),
          maxCacheAgeMs,
          retryDelayMs: DEFAULT_FETCH_RETRY_DELAY_MS,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(options.hostLimiter !== undefined ? { hostLimiter: options.hostLimiter } : {}),
          ...(store !== undefined ? { conditionalStore: store, lookupFailed } : {}),
        },
      );
    },
  };
}

const MAX_PROCESS_PAGES = 512;
const pageBodies = new Map<string, string>();

/** Last good decoded pages for a process with no edge cache, oldest dropped first. */
const processPages = {
  match: async (key: string) => {
    const body = pageBodies.get(key);
    return body === undefined ? undefined : new Response(body);
  },
  put: async (key: string, response: Response) => {
    const body = await response.text();
    pageBodies.delete(key);
    pageBodies.set(key, body);
    if (pageBodies.size > MAX_PROCESS_PAGES) pageBodies.delete(pageBodies.keys().next().value!);
  },
} as unknown as Cache;

/** Assembled source results in the same store as the pages. A failed read or write is a miss. */
function assembledFeeds(store: ConditionalGetStore | undefined): AlertFeedContext["assembled"] {
  if (!store) return undefined;
  const key = (identity: string) => conditionalCacheKey("assembled", new Headers(), identity);
  return {
    read: async (identity) => {
      try {
        const hit = await store.cache.match(await key(identity));
        if (!hit) return undefined;
        const { at, maxAgeMs, feed } = (await hit.json()) as {
          at: number;
          maxAgeMs: number;
          feed: unknown;
        };
        const age = store.now() - at;
        if (!(age >= 0 && age <= maxAgeMs)) return undefined;
        return Schema.decodeUnknownSync(DecodedFeedSchema)(feed);
      } catch {
        return undefined;
      }
    },
    write: async (identity, feed, maxAgeMs) => {
      try {
        await store.cache.put(
          await key(identity),
          new Response(JSON.stringify({ at: store.now(), maxAgeMs, feed }), {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "public, max-age=900",
            },
          }),
        );
      } catch {
        // The next read assembles it again.
      }
    },
  };
}

/**
 * Resolves the conditional-fetch store. Cloudflare persists validators plus
 * the last decoded value in `caches.default`, so unchanged boards answer 304
 * with zero decode work. Everywhere else the path stays an unconditional
 * fetch and decode.
 */
function resolveConditionalStore(
  options: FetchAgencyAlertsOptions,
  hostingTarget: HostingTarget,
): ConditionalGetStore | undefined {
  if (options.conditionalCache !== undefined) {
    return { cache: options.conditionalCache, now: options.now };
  }
  if (hostingTarget !== "cloudflare") return undefined;
  try {
    // `caches.default` is a Cloudflare extension to the CacheStorage shape in
    // the DOM lib, so the capability is probed structurally, not by type.
    const storage =
      typeof caches !== "undefined"
        ? (caches as CacheStorage & { readonly default?: Cache })
        : undefined;
    const cache = storage?.default;
    return cache === undefined ? undefined : { cache, now: options.now };
  } catch {
    return undefined;
  }
}

function validateAgencySnapshot(
  options: FetchAgencyAlertsOptions,
  snapshot: unknown,
): Effect.Effect<AgencySnapshot, AlertFetchError> {
  return Effect.try({
    try: () => Schema.decodeUnknownSync(ServerAgencySnapshotSchema)(snapshot),
    catch: (cause) =>
      alertError(options, "snapshot", "Normalized snapshot failed contract validation", cause),
  });
}
