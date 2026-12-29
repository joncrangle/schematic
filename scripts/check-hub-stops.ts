#!/usr/bin/env bun
/**
 * Names the interchange stops production's D1 lacks, which leave a hub's board incomplete. Exits 1
 * if there are any or D1 can't be read. It only reads D1, about two rows per hub stop.
 *
 * With --warn it reports and exits 0, for deploys: the nightly refresh deploys new hub stops just
 * before it writes them to D1, and its test step has no Cloudflare credentials.
 *
 * Usage:
 *   bun scripts/check-hub-stops.ts [--config=<Wrangler config>] [--warn]
 */
import { resolve } from "node:path";
import { loadInterchanges } from "~/agencies/interchanges";
import type { InterchangeDataset } from "~/domain/map/Interchange";
import { TRANSIT_BINDING_NAME } from "~/infrastructure/storage/RuntimeBindings";
import { RemoteCommandError } from "~/infrastructure/storage/surfaceStore/remoteCommandError";
import { createRemoteSeedSyncStore, type RemoteSeedSyncStore } from "./lib/remote-seed-store";

/** One line per hub and agency whose stops D1 lacks. */
export async function describeMissingHubStops(
  hubs: InterchangeDataset,
  store: Pick<RemoteSeedSyncStore, "findMissingStops">,
): Promise<readonly string[]> {
  const wanted = new Map<string, Set<string>>();
  for (const { agencyId, feedStopIds = [] } of hubs.flatMap((hub) => hub.endpoints))
    for (const id of feedStopIds) wanted.set(agencyId, (wanted.get(agencyId) ?? new Set()).add(id));
  const missing = await store.findMissingStops(wanted);
  return hubs.flatMap((hub) =>
    [...new Set(hub.endpoints.map((endpoint) => endpoint.agencyId))].flatMap((agencyId) => {
      const listed = hub.endpoints.flatMap((endpoint) =>
        endpoint.agencyId === agencyId ? (endpoint.feedStopIds ?? []) : [],
      );
      const gone = [...new Set(listed)].filter((id) => missing.get(agencyId)?.has(id));
      return gone.length ? [`${hub.id}: ${agencyId} ${gone.join(", ")}`] : [];
    }),
  );
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const config = args.find((arg) => arg.startsWith("--config="))?.slice("--config=".length);
  const failure = args.includes("--warn") ? 0 : 1;
  try {
    const lines = await describeMissingHubStops(
      loadInterchanges(),
      createRemoteSeedSyncStore({
        bindingName: TRANSIT_BINDING_NAME,
        schema: [],
        ...(config ? { configPath: resolve(config) } : {}),
      }),
    );
    if (lines.length) {
      console.warn(
        `Hub stops missing from D1 (${lines.length}); those boards are incomplete. Seed each agency, or rebuild the hubs from the stops D1 holds:\n${lines.map((line) => `  ${line}`).join("\n")}`,
      );
      process.exitCode = failure;
    } else console.log("Every hub stop is in D1.");
  } catch (error) {
    // Wrangler output may carry credentials; only the redacted reason is printed.
    const why = error instanceof RemoteCommandError ? error.reason : "unexpected answer";
    console.warn(`Hub stops could not be checked against D1: ${why}`);
    process.exitCode = failure;
  }
}
