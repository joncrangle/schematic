import "server-only";
import * as Effect from "effect/Effect";
import { getScheduledStopTimes } from "./ScheduleServer";
import type { AgencyProvider } from "~/agencies/types";
import { createAgencyRuntime, type AgencyRuntimeContext } from "./AgencyRuntime";
import { upstreamFetch } from "~/infrastructure/http/upstreamFetch";
import { getFeedSecret } from "~/infrastructure/env/ServerEnv";
import { getDevRequestOrigin } from "./devRequestOrigin";
import { getAlertIdentityLookups } from "./AlertIdentityServer";
import { createSharedStationReads } from "./sharedStationReads";
import { lazyAgencySurfaceStore } from "./surface/agencyStore";
import { timetableEndCheck } from "./timetableEnd";
import { withFeedLogins } from "./feedLogins";
import { withSharedFeeds } from "./sharedFeeds";

/** Owns server defaults for every capability, including snapshots requested by Nearby. */
export function createServerAgencyRuntime(
  provider: AgencyProvider,
  overrides: Partial<AgencyRuntimeContext> = {},
) {
  return createAgencyRuntime(provider, {
    now: () => Date.now(),
    getSecret: getFeedSecret,
    devProxyOrigin: getDevRequestOrigin(),
    ...getAlertIdentityLookups(provider.manifest.id),
    getScheduledStopTimes: getScheduledStopTimes(
      provider.manifest.id,
      provider.manifest.timezone ?? "UTC",
      overrides.now ?? Date.now,
    ),
    timetableHasEnded: timetableEndCheck(provider.manifest, overrides.now),
    getRouteNames: () =>
      lazyAgencySurfaceStore(provider.manifest.id).pipe(
        Effect.flatMap((store) => store.getAllRoutes()),
        Effect.map((routes) => new Map(routes.map((route) => [route.id, route.shortName]))),
      ),
    sharedStationReads: createSharedStationReads(
      provider.manifest.id,
      lazyAgencySurfaceStore(provider.manifest.id, provider.schematic?.stationIndex),
    ),
    ...overrides,
    fetch: withSharedFeeds(provider, withFeedLogins(provider, overrides.fetch ?? upstreamFetch)),
  });
}
