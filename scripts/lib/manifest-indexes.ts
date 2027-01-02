/**
 * Seed-written manifest indexes: vendor and realtime lookups joined to one
 * static feed. The seed and the nightly refresh both compile them here, from the
 * archives they compile station data from, so the two cannot drift.
 */
import type { AgencyProvider, RealtimeFeedConfig } from "~/agencies/types";
import { buildCitywayIndex } from "~/infrastructure/gtfs/citywayIndex";
import { buildFerrySailingLegIndex } from "~/infrastructure/gtfs/ferrySailingLegIndex";
import { passioPatternIndex } from "~/infrastructure/gtfs/passioArchive";
import { samsaraStationIndex } from "~/infrastructure/gtfs/samsaraStationsArchive";
import { stationTimetableIndex } from "~/infrastructure/gtfs/stationTimetableArchive";
import { buildSwivIndex } from "~/infrastructure/gtfs/swivIndex";
import { buildTmixStopAreaIndex } from "~/infrastructure/gtfs/tmixStopAreaIndex";
import { buildTrainMapGtfsIndex } from "~/infrastructure/gtfs/trainMapIndex";
import { buildTsimobileGtfsIndex } from "~/infrastructure/gtfs/tsimobileIndex";
import { buildZenbusIndex, buildZenbusStopCodeMap } from "~/infrastructure/gtfs/zenbusArchive";
import type { AgencySeedConfig } from "./gtfs-seeder-core";
import { formatJsonLikeFormatter } from "./json-format";
import type { ServiceCut } from "./service-cut";

type Fields = Readonly<Record<string, unknown>>;
type RawManifest = {
  realtime: { feeds: Record<string, unknown>[] };
  alerts?: Record<string, unknown>[];
};

interface IndexContext {
  readonly archives: readonly Buffer[];
  readonly config: AgencySeedConfig;
  readonly fetch: typeof fetch;
}

/** A vendor roster that could not be read, or does not match the static feed it is joined to. */
export class VendorLookupError extends Error {
  override readonly name = "VendorLookupError";
  constructor(cause: unknown) {
    let inner = cause;
    while (inner instanceof Error && inner.cause instanceof Error) inner = inner.cause;
    super(`vendor lookup failed: ${inner instanceof Error ? inner.message : String(inner)}`, {
      cause,
    });
  }
}

const LOOKUP_ATTEMPTS = 2;

/** These rosters come from the vendor beside the static feed, so they can change without it. */
async function vendorLookup<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++)
    try {
      return await read();
    } catch (error) {
      if (attempt >= LOOKUP_ATTEMPTS) throw new VendorLookupError(error);
    }
}

/** How to compile one realtime feed's generated fields, or undefined when it has none. */
function feedIndexBuilder(
  provider: AgencyProvider,
  feed: RealtimeFeedConfig,
): ((context: IndexContext) => Promise<Fields>) | undefined {
  const archiveOf = (built: "samsaraStations" | "passio") =>
    (provider.staticTopology.feeds ?? []).findIndex((source) => source[built]);
  switch (feed.kind) {
    case "samsara_boards": {
      const source = archiveOf("samsaraStations");
      return source < 0
        ? undefined
        : async ({ archives }) => ({ stations: await samsaraStationIndex(archives[source]!) });
    }
    case "passio": {
      const source = archiveOf("passio");
      return source < 0 ? undefined : ({ archives }) => passioPatternIndex(archives[source]!);
    }
    case "cityway":
      return async ({ archives, fetch }) => ({
        stopMap: await vendorLookup(() => buildCitywayIndex(feed, archives, fetch)),
      });
    case "cadavl_swiv":
      return async ({ archives, fetch }) => ({
        ...(await vendorLookup(() => buildSwivIndex(feed, archives, fetch))),
      });
    case "tmix_anyride":
      return feed.stopAreaMap
        ? async ({ archives, fetch }) => ({
            stopAreaMap: await vendorLookup(() => buildTmixStopAreaIndex(archives, feed, fetch)),
          })
        : undefined;
    case "zenbus":
      return async ({ archives }) => ({ gtfsIndex: await buildZenbusIndex(archives) });
    case "tsimobile":
      return async ({ archives }) => ({ gtfsIndex: await buildTsimobileGtfsIndex(archives) });
    case "train_map":
      return async ({ archives, config }) => ({
        gtfsIndex: await buildTrainMapGtfsIndex(archives, config),
      });
    case "station_timetables":
      // The board feed is the sole static source, so its archive is the only one.
      return ({ archives }) => stationTimetableIndex(archives[0]!, feed);
    case "ferry_sailing_boards":
    case "ferry_vessel_sailings":
      return ({ archives }) => buildFerrySailingLegIndex(archives, feed.terminals);
    default:
      return undefined;
  }
}

/** True when a seed writes indexes from this agency's feed into its manifest. */
export function writesManifestIndexes(provider: AgencyProvider): boolean {
  return (provider.realtime?.feeds ?? []).some((feed) => feedIndexBuilder(provider, feed));
}

/** One generated list's entries in the committed manifest and in the rebuilt one. */
export interface IndexSize {
  readonly name: string;
  readonly before: number;
  readonly after: number;
}

/** Entries of a generated index; an entry holding a list counts once per item. */
function entryCount(value: unknown): number {
  return Object.values((value ?? {}) as Fields).reduce(
    (total: number, item) => total + (Array.isArray(item) ? item.length : 1),
    0,
  );
}

/** A train index holds two lists that can each collapse; every other field is one list. */
function countedLists(name: string, value: unknown): ReadonlyMap<string, unknown> {
  const fields = (value ?? {}) as Fields;
  return name === "gtfsIndex" && "trains" in fields && "stops" in fields
    ? new Map([
        ["gtfsIndex.stops", fields.stops],
        ["gtfsIndex.trains", fields.trains],
      ])
    : new Map([[name, value]]);
}

/** Rebuilds every generated index in a manifest, laid out as the formatter prints it. */
export async function compileManifestIndexes(input: {
  readonly provider: AgencyProvider;
  readonly config: AgencySeedConfig;
  readonly archives: readonly Buffer[];
  /** The committed manifest.json. */
  readonly source: string;
  readonly fetch?: typeof fetch;
}): Promise<{ readonly source: string; readonly sizes: readonly IndexSize[] }> {
  const { provider, config, archives } = input;
  const context: IndexContext = { archives, config, fetch: input.fetch ?? globalThis.fetch };
  const raw = JSON.parse(input.source) as RawManifest;
  const sizes: IndexSize[] = [];
  const write = (target: Record<string, unknown>, fields: Fields) => {
    for (const [field, value] of Object.entries(fields)) {
      const committed = countedLists(field, target[field]);
      for (const [name, list] of countedLists(field, value))
        sizes.push({ name, before: entryCount(committed.get(name)), after: entryCount(list) });
      target[field] = value;
    }
  };
  for (const [index, feed] of (provider.realtime?.feeds ?? []).entries()) {
    const build = feedIndexBuilder(provider, feed);
    if (!build) continue;
    write(raw.realtime.feeds[index]!, await build(context));
    if (feed.kind !== "zenbus") continue;
    const stopCodeMap = await buildZenbusStopCodeMap(archives);
    for (const alert of raw.alerts ?? [])
      if (alert.type === "zenbus-messages") write(alert, { stopCodeMap });
  }
  return { source: `${formatJsonLikeFormatter(raw)}\n`, sizes };
}

/** Seasonal timetables have dropped up to a fifth of an index; a broken one drops far more. */
const MAX_LOST_SHARE = 1 / 3;

/** A feed that lost most of a list: a partial export, or service that really shrank. */
export class CollapsedListError extends Error {
  /** What is known of the smaller network so far; absent for a manifest index. */
  readonly cut?: ServiceCut;
  constructor(message: string, cut?: ServiceCut) {
    super(message);
    this.cut = cut;
  }
}

export const hasCollapsed = ({ before, after }: Pick<IndexSize, "before" | "after">): boolean =>
  before - after > before * MAX_LOST_SHARE;

/**
 * Throws when a regenerated list lost more than a third of its committed
 * entries, which would hide service. Entries may all be renamed, so only their
 * number counts. A manual seed accepts the smaller list.
 */
export function assertNotCollapsed({ name, before, after }: IndexSize, cut?: ServiceCut): void {
  if (hasCollapsed({ before, after }))
    throw new CollapsedListError(
      `${name} fell from ${before} to ${after} entries, more than a third; if service really shrank, reseed this agency and commit the result`,
      cut,
    );
}
