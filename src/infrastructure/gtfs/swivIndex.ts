import * as Schema from "effect/Schema";
import type { RealtimeFeedConfig } from "~/agencies/types";
import { readResponseBody } from "../realtime/fetchDecodedFeeds";
import { processArchiveCsv, readGtfsArchive } from "./archive";

const topoSchema = Schema.Struct({
  topo: Schema.Array(
    Schema.Struct({
      ligne: Schema.Array(Schema.Struct({ idLigne: Schema.Number, mnemo: Schema.String })),
      pointArret: Schema.Array(
        Schema.Struct({ idPointArret: Schema.Number, stopCode: Schema.String }),
      ),
    }),
  ),
});

export interface SwivIndex {
  readonly stopMap: Record<string, string>;
  readonly lineMap: Record<string, string>;
}

/**
 * Joins SWIV's internal stop and line ids to static GTFS at seed time:
 * `stopCode` to `stop_code`, and line `mnemo` to `route_id`.
 */
export function buildSwivIndexFromTopology(
  body: unknown,
  stopsByCode: ReadonlyMap<string, readonly string[]>,
  routeIds: ReadonlySet<string>,
): SwivIndex {
  const blocks = Schema.decodeUnknownSync(topoSchema)(body).topo;
  const lines = blocks.flatMap((block) => block.ligne);
  const stops = blocks.flatMap((block) => block.pointArret);
  if (!lines.length || !stops.length) throw new Error("SWIV topology is empty");
  const lineMap: Record<string, string> = {};
  for (const line of lines) {
    if (!routeIds.has(line.mnemo))
      throw new Error(`SWIV line is missing from static feed: ${line.idLigne} ${line.mnemo}`);
    lineMap[String(line.idLigne)] = line.mnemo;
  }
  const stopMap: Record<string, string> = {};
  for (const stop of stops) {
    const candidates = stopsByCode.get(stop.stopCode);
    if (!candidates?.length)
      throw new Error(`SWIV stop is missing from static feed: ${stop.stopCode}`);
    if (candidates.length > 1)
      throw new Error(`SWIV stop code is ambiguous in static feed: ${stop.stopCode}`);
    if (stopMap[candidates[0]] !== undefined)
      throw new Error(`Static stop has two SWIV stops: ${candidates[0]}`);
    stopMap[candidates[0]] = String(stop.idPointArret);
  }
  const sorted = (record: Record<string, string>) =>
    Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
  return { stopMap: sorted(stopMap), lineMap: sorted(lineMap) };
}

/** A large network's topology outgrows the feed limit; only the seed reads it. */
const MAX_TOPOLOGY_BYTES = 32 * 1024 * 1024;

async function readTopology(url: string, fetch: typeof globalThis.fetch): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`SWIV topology read failed: HTTP ${response.status}`);
  const bytes = await readResponseBody(response, url, undefined, MAX_TOPOLOGY_BYTES);
  return JSON.parse(new TextDecoder().decode(bytes));
}

export async function buildSwivIndex(
  feed: Extract<RealtimeFeedConfig, { kind: "cadavl_swiv" }>,
  archives: readonly Uint8Array[],
  fetch: typeof globalThis.fetch,
): Promise<SwivIndex> {
  const stopsByCode = new Map<string, string[]>(),
    routeIds = new Set<string>();
  for (const bytes of archives) {
    const archive = readGtfsArchive(bytes);
    await processArchiveCsv(archive, "stops.txt", ["stop_id"], (get) => {
      const type = get("location_type");
      const code = get("stop_code");
      if ((type && type !== "0") || !code) return;
      stopsByCode.set(code, [...(stopsByCode.get(code) ?? []), get("stop_id")]);
    });
    await processArchiveCsv(archive, "routes.txt", ["route_id"], (get) => {
      routeIds.add(get("route_id"));
    });
  }
  const body = await readTopology(`${feed.url.replace(/\/+$/u, "")}/topo`, fetch);
  return buildSwivIndexFromTopology(body, stopsByCode, routeIds);
}
