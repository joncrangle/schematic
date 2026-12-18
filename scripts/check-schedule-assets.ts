#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import { allProviders } from "~/agencies";
import { scheduleExpiryWarnings } from "~/infrastructure/gtfs/serviceExpiry";
import { AlertIdentityCatalogSchema } from "~/infrastructure/alerts/alertIdentityArtifacts";
import {
  ScheduleCatalogSchema,
  readsStaticSchedules,
} from "~/infrastructure/gtfs/schedules/artifacts";
import { verifyScheduleAgency } from "./lib/schedule-asset-check";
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
  verifyScheduleAgency("public", agency, entry, alertCatalog.agencies[agency]);
}
for (const warning of scheduleExpiryWarnings(catalog.agencies, Date.now()))
  console.warn(`deploy:check: warning: ${warning}`);
console.log("Static schedule assets verified");
