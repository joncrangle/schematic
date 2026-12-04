import type { AgencySpec, Cadence, Listing, Locale, Sequence } from "./model";

/** A fictional agency: three lines, two surface routes, six stations. */
export function makeAgencySpec(id: string, cadence: Cadence): AgencySpec {
  return {
    id,
    cadence,
    lines: ["L1", "L2", "L3"],
    routes: ["R10", "R20"],
    stations: [
      { id: "s1", name: "Alpha", lines: ["L1"], boardingRoutes: [] },
      { id: "s2", name: "Bravo", lines: ["L1", "L2"], boardingRoutes: [] },
      { id: "s3", name: "Charlie", lines: ["L2"], boardingRoutes: [] },
      // Reaches L1 only through the route its boarding ID names.
      { id: "s4", name: "Delta", lines: ["L3"], boardingRoutes: ["R10"] },
      { id: "s5", name: "Echo", lines: ["L3"], boardingRoutes: [] },
      { id: "s6", name: "Foxtrot", lines: ["L2", "L3"], boardingRoutes: ["R20"] },
    ],
    routeLineMap: { R10: "L1" },
  };
}

const SOURCES: Record<Cadence, readonly { type: string }[]> = {
  fast: [{ type: "gtfs-rt" }],
  slow: [{ type: "rss" }],
  mixed: [{ type: "gtfs-rt" }, { type: "rss" }],
};

export function agencyManifest(spec: AgencySpec): unknown {
  return {
    id: spec.id,
    name: `Replay ${spec.id}`,
    locale: "en-CA",
    timezone: "UTC",
    bounds: [{ minLat: 43, maxLat: 44, minLon: -80, maxLon: -79 }],
    modes: ["subway", "bus"],
    stationService: { routeType: "subway" },
    attribution: { name: "Replay Open Data", url: "https://example.test/data", license: "CC0" },
    status: "active",
    alerts: SOURCES[spec.cadence].map((source, index) => ({
      ...source,
      url: `https://example.test/${spec.id}/alerts-${index}`,
      ...(source.type === "rss" ? { expiryPolicy: "publication-age", maxAgeMinutes: 120 } : {}),
    })),
    staticTopology: {
      source: "seed",
      feeds: [
        { name: "Replay", url: "https://example.test/gtfs.zip", cacheFileName: `${spec.id}.zip` },
      ],
    },
    realtime: {
      feeds: [
        { kind: "vehicle_positions", url: "https://example.test/vehicles", format: "protobuf" },
        { kind: "trip_updates", url: "https://example.test/trips", format: "protobuf" },
      ],
    },
    alertInterpretation: { routeLineMap: spec.routeLineMap },
  };
}

export function agencySchematic(spec: AgencySpec): unknown {
  const stations = spec.stations.map((station, index) => ({
    id: station.id,
    name: station.name,
    x: 10 + index * 14,
    y: 10 + index * 12,
    lines: station.lines,
  }));
  const lines = spec.lines.map((line) => {
    const members = stations.filter((station) => station.lines.includes(line));
    return {
      id: line,
      name: `Line ${line}`,
      color: "#123456",
      points: members.map(({ x, y }) => ({ x, y })),
    };
  });
  return {
    viewBoxWidth: 100,
    viewBoxHeight: 100,
    lines,
    stations,
    sequences: Object.fromEntries(
      lines.map((line) => [
        line.id,
        stations.filter((station) => station.lines.includes(line.id)).map(({ id }) => id),
      ]),
    ),
    viewport: { bounds: { minX: 0, maxX: 100, minY: 0, maxY: 100 }, minZoom: 0.5, maxZoom: 4 },
    geoProjection: {
      refLonWest: -80,
      refLonEast: -79,
      refXWest: 0,
      refXEast: 100,
      refLatNorth: 44,
      refLatSouth: 43,
      refYNorth: 0,
      refYSouth: 100,
    },
    stationIndex: spec.stations.map((station, index) => ({
      id: `feed-${station.id}`,
      schematicId: station.id,
      name: station.name,
      lines: station.lines,
      platformIds: [`platform-${station.id}`],
      lat: 44 - (10 + index * 12) / 100,
      lon: -80 + (10 + index * 14) / 100,
      ...(station.boardingRoutes.length > 0 ? { departureRouteIds: station.boardingRoutes } : {}),
    })),
  };
}

const LABEL: Record<Listing["severity"], string> = {
  severe: "service suspended",
  degraded: "delays",
  normal: "service normal",
};

/** The text a locale sees; the other language gets a distinct copy, as a real feed does. */
const localized = (locale: Locale, text: string) => (locale === "fr-CA" ? `[fr] ${text}` : text);

export function alertFor(listing: Listing, locale: Locale, spec: AgencySpec) {
  const dated = listing.titleDate ? ` ${listing.titleDate}` : "";
  const stationName = (id: string) => spec.stations.find((station) => station.id === id)!.name;
  return {
    id: listing.id,
    kind: listing.severity === "severe" ? "suspension" : "delay",
    severity: listing.severity,
    lifecycle: listing.lifecycle,
    scope: listing.scope,
    ...(listing.lines ? { affectedLineIds: listing.lines } : {}),
    ...(listing.routes ? { affectedRouteIds: listing.routes } : {}),
    ...(listing.stations
      ? {
          affectedStations: listing.stations.map((id) => ({
            stationId: id,
            stationName: stationName(id),
          })),
        }
      : {}),
    title: localized(locale, `N${listing.notice} ${LABEL[listing.severity]}${dated}`),
    description: localized(locale, `N${listing.notice} rev${listing.rev}`),
    startsAt: listing.from,
    updatedAt: listing.from,
    ...(listing.merged?.length ? { mergedAlertIds: listing.merged } : {}),
    ...(listing.partialOnly ? { partialSourceOnly: true as const } : {}),
  };
}

export const listedAt = (sequence: Sequence, agencyId: string, t: number): Listing[] =>
  sequence.listings.filter((l) => l.agencyId === agencyId && l.from <= t && t < l.to);

/** What a feed would hand the evaluator for one agency and language at time `t`. */
export function snapshotAt(sequence: Sequence, agencyId: string, locale: Locale, t: number) {
  const spec = sequence.agencies.find((agency) => agency.id === agencyId)!;
  const fault = sequence.readFaults.find((f) => f.agencyId === agencyId && f.from <= t && t < f.to);
  const listed = listedAt(sequence, agencyId, t).filter(
    (listing) => !(fault?.mode !== "unavailable" && fault?.omit.includes(listing.id)),
  );
  const alerts = listed.map((listing) => alertFor(listing, locale, spec));
  return {
    mode: fault?.mode ?? "complete",
    listed,
    snapshot: {
      agencyId,
      generatedAt: t,
      freshness: fault ? ("stale" as const) : ("live" as const),
      // Each side's own Core flags an empty-source read, so the runner adds those.
      ...(fault && fault.mode !== "empty-source" ? { partialRead: true } : {}),
      ...(fault?.mode === "coverage-partial" ? { partialCoverage: true } : {}),
      alerts,
    },
  };
}
