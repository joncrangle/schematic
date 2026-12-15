#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as Schema from "effect/Schema";
import { allProviders } from "~/agencies";
import { scheduleExpiryWarnings } from "~/infrastructure/gtfs/serviceExpiry";
import {
  ALERT_IDENTITY_BUCKETS,
  AlertIdentityCatalogSchema,
} from "~/infrastructure/alerts/alertIdentityArtifacts";
import {
  ScheduleCatalogSchema,
  SchedulePackSchema,
  scheduleAssetPath,
  scheduleBucket,
  MAX_NEW_PACK_READS,
  MAX_REFRESH_ASSET_READS,
  MAX_SCHEDULE_ASSET_BYTES,
  readsStaticSchedules,
  publishedServiceDates,
  type ServiceCalendar,
} from "~/infrastructure/gtfs/schedules/artifacts";
const catalog = Schema.decodeUnknownSync(ScheduleCatalogSchema)(
  JSON.parse(readFileSync("src/generated/gtfs-schedules.json", "utf8")),
);
const alertCatalog = Schema.decodeUnknownSync(AlertIdentityCatalogSchema)(
  JSON.parse(readFileSync("src/generated/alert-identities.json", "utf8")),
);
const eligible = new Set(
  allProviders()
    .filter((provider) => provider.realtime?.feeds.some(readsStaticSchedules))
    .map((provider) => provider.manifest.id),
);
for (const id of eligible)
  if (!catalog.agencies[id])
    throw new Error(`Generate static schedules for ${id} before deployment`);
for (const [agency, entry] of Object.entries(catalog.agencies)) {
  if (!eligible.has(agency)) throw new Error(`Remove obsolete schedule generation for ${agency}`);
  const calendars: ServiceCalendar[] = [];
  let published = 0;
  // A refresh may judge any route, so it must fit a cold isolate's budget of asset reads.
  if (entry.packs.length > MAX_NEW_PACK_READS)
    throw new Error(`Schedule packs for ${agency} exceed one refresh's read budget`);
  // A trip feed may also look up every trip's route, which reads each alert trip partition.
  const alertTrips = alertCatalog.agencies[agency];
  const tripReads = alertTrips?.trips ? (alertTrips.tripBuckets ?? ALERT_IDENTITY_BUCKETS) : 0;
  if (entry.packs.length + tripReads > MAX_REFRESH_ASSET_READS)
    throw new Error(`Schedule and trip assets for ${agency} exceed one refresh's read budget`);
  for (const rawIds of Object.values(entry.routeAliases ?? {}))
    if (!rawIds.every((id) => Object.hasOwn(entry.routes, id)))
      throw new Error(`Invalid schedule route alias for ${agency}`);
  for (const buckets of Object.values(entry.routes))
    if (
      !buckets.length ||
      (buckets.length & (buckets.length - 1)) !== 0 ||
      buckets.some((pack) => !entry.packs[pack])
    )
      throw new Error("Invalid schedule partition count");
  for (const [index, ref] of entry.packs.entries()) {
    const bytes = readFileSync(join("public", scheduleAssetPath(agency, ref.hash)));
    if (ref.bytes > MAX_SCHEDULE_ASSET_BYTES) throw new Error("Oversized schedule pack");
    if (bytes.length !== ref.bytes || createHash("sha256").update(bytes).digest("hex") !== ref.hash)
      throw new Error(`Invalid schedule bytes for ${agency}`);
    const data = Schema.decodeUnknownSync(SchedulePackSchema)(JSON.parse(bytes.toString("utf8")));
    if (data.agencyId !== agency) throw new Error("Invalid schedule scope");
    for (const timing of data.timings)
      if (!data.stops[timing.stops] || timing.times.length !== 2 * data.stops[timing.stops].length)
        throw new Error("Invalid schedule timing");
    const held = new Set<string>();
    for (const { route, count, bucket, trips } of data.routes) {
      const buckets = entry.routes[route];
      if (
        buckets?.length !== count ||
        buckets[bucket] !== index ||
        held.has(`${route}\0${bucket}`) ||
        Object.entries(trips).some(
          ([trip, variants]) =>
            scheduleBucket(trip, count) !== bucket ||
            variants.some(
              ([calendar, , timing]) => !data.calendars[calendar] || !data.timings[timing],
            ),
        )
      )
        throw new Error("Invalid schedule scope");
      held.add(`${route}\0${bucket}`);
    }
    calendars.push(...data.calendars);
    published += held.size;
  }
  const expected = Object.values(entry.routes).reduce((sum, buckets) => sum + buckets.length, 0);
  if (published !== expected) throw new Error(`Incomplete schedule packs for ${agency}`);
  // A pack no route reads would spend one of a refresh's reads on nothing.
  const used = new Set(Object.values(entry.routes).flat());
  if (entry.packs.some((_, index) => !used.has(index)))
    throw new Error(`Unused schedule pack for ${agency}`);
  const dates = publishedServiceDates(calendars);
  if (dates?.from !== entry.serviceDates.from || dates.to !== entry.serviceDates.to)
    throw new Error(`Invalid schedule service dates for ${agency}`);
}
for (const warning of scheduleExpiryWarnings(catalog.agencies, Date.now()))
  console.warn(`deploy:check: warning: ${warning}`);
console.log("Static schedule assets verified");
