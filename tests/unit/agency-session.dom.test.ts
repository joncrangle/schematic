// @vitest-environment happy-dom
// Session transitions need Solid's client runtime; SSR does not rerun memos after writes.
import { describe, expect, it } from "vitest";
import { createRoot, createSignal, flush } from "solid-js";
import { createAgencySession } from "~/services/session/AgencySession";
import type { LocationLadder } from "~/domain/location/locationLadder";
import type { BrowserAgency, Schematic } from "~/agencies/types";
import { withSchematic } from "../helpers/browser-agency";
import type { InterchangeFocus } from "~/components/map/interchange-navigation";
import type { InterchangeStationReference } from "~/domain/map/Interchange";

const miniSchematic = {
  viewBoxWidth: 100,
  viewBoxHeight: 100,
  lines: [
    {
      id: "L1",
      name: "Line 1",
      color: "#000",
      points: [
        { x: 10, y: 10 },
        { x: 90, y: 90 },
      ],
    },
  ],
  stations: [
    { id: "alpha", name: "Alpha", x: 10, y: 10, lines: ["L1"] },
    { id: "beta", name: "Beta", x: 90, y: 90, lines: ["L1"] },
  ],
  sequences: { L1: ["alpha", "beta"] },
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
} as const;

function makeProviders(): BrowserAgency[] {
  const ttc: BrowserAgency = {
    ...withSchematic(miniSchematic as unknown as Schematic),
    manifest: {
      id: "ttc",
      name: "TTC",
      locale: "en-CA",
      timezone: "America/Toronto",
      bounds: [{ minLat: 43.58, maxLat: 43.86, minLon: -79.64, maxLon: -79.11 }],
      modes: ["subway"],
      stationService: { routeType: "subway" },
      attribution: { name: "City", url: "https://example.com", license: "MIT" },
      status: "active",
    },
  };
  const go: BrowserAgency = {
    ...withSchematic(miniSchematic as unknown as Schematic),
    manifest: {
      id: "go",
      name: "GO Transit",
      locale: "en-CA",
      timezone: "America/Toronto",
      bounds: [{ minLat: 43.25, maxLat: 44.5, minLon: -79.9, maxLon: -78.9 }],
      modes: ["rail"],
      stationService: { routeType: "rail" },
      attribution: { name: "Metrolinx", url: "https://example.com", license: "MIT" },
      status: "experimental",
    },
  };
  const yrt: BrowserAgency = {
    ...withSchematic(miniSchematic as unknown as Schematic),
    manifest: {
      id: "yrt",
      name: "YRT",
      locale: "en-CA",
      timezone: "America/Toronto",
      bounds: [{ minLat: 43.8, maxLat: 44.2, minLon: -79.6, maxLon: -79.2 }],
      modes: ["bus"],
      stationService: { routeType: "bus" },
      attribution: { name: "YRT", url: "https://example.com", license: "MIT" },
      status: "experimental",
    },
  };
  return [ttc, go, yrt];
}

function createMockLadder(
  override: Partial<LocationLadder> & {
    fix?: import("~/domain/location/locationLadder").Coordinates | null;
    source?: import("~/lib/location-source").LocationSource;
    statusValue?: import("~/domain/location/locationLadder").GeolocationStatus;
  } = {},
) {
  let fix = override.fix ?? null;
  let source = override.source ?? "default";
  let status = override.statusValue ?? "idle";
  const listeners = new Set<() => void>();
  const ladder = {
    effectiveFix: () => ({ fix, source }),
    status: () => status,
    subscribe: (cb: () => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    errorMessage: () => null,
    request: () => {},
    startPriming: () => {},
    cancelPriming: () => {},
    applySpoof: () => {},
    clearSpoof: () => {},
    restorePersistedSpoof: () => {},
    seedCoarse: async () => {},
    coarseSeedState: () => ({ status: "idle" as const }),
    seededCoarse: () => null,
    clearLocation: () => {},
    checkExpiry: () => {},
    markPermissionDenied: () => {},
    dispose: () => {},
    _setFix: (newFix: typeof fix, newSource: typeof source, newStatus: typeof status) => {
      fix = newFix;
      source = newSource;
      status = newStatus;
      for (const l of listeners) l();
    },
  };
  // allow overrides
  Object.assign(ladder, override);
  return ladder as unknown as LocationLadder & {
    _setFix: (
      f: import("~/domain/location/locationLadder").Coordinates | null,
      s: import("~/lib/location-source").LocationSource,
      st: import("~/domain/location/locationLadder").GeolocationStatus,
    ) => void;
  };
}

const ttcUnion: InterchangeStationReference = { agencyId: "ttc", stationId: "union" };
const goUnion: InterchangeStationReference = { agencyId: "go", stationId: "union" };
const yrtFinch: InterchangeStationReference = { agencyId: "yrt", stationId: "finch" };

function focusFor(
  target: InterchangeStationReference,
  origin: InterchangeStationReference,
): InterchangeFocus {
  return {
    agencyId: target.agencyId,
    stationId: target.stationId,
    stationName: target.stationId,
    origin,
    screenScale: 1,
  };
}

describe("AgencySession — deep session ownership (no DOM)", () => {
  it("keeps Automatic selected while displaying a temporary interchange agency", () =>
    createRoot((dispose) => {
      const providers = makeProviders();
      const ladder = createMockLadder({
        fix: { latitude: 43.65, longitude: -79.38, timestamp: 1 },
        source: "gps",
        statusValue: "granted",
      });
      const session = createAgencySession({
        providers: () => providers,
        selection: () => "auto",
        locationLadder: ladder,
      });

      session.navigateToInterchange(focusFor(goUnion, ttcUnion));
      // Writes are staged: commit before asserting or chaining.
      flush();

      expect(session.isTemporary()).toBe(true);
      expect(session.displayedAgencyId()).toBe("go");
      expect(session.displayedAgency()?.manifest.id).toBe("go");
      expect(session.baseAgency()?.manifest.id).toBe("ttc");
      expect(session.snapshot().agencyId).toBe("ttc");
      expect(session.temporaryOrigin()).toEqual(ttcUnion);
      dispose();
    }));

  it("restores saved pinned selection when clearing via picker", () =>
    createRoot((dispose) => {
      const providers = makeProviders();
      const ladder = createMockLadder();
      const [selection, setSelection] = createSignal<"auto" | string>("ttc", {
        ownedWrite: true,
      });
      const session = createAgencySession({
        providers: () => providers,
        selection,
        setSelection: (s) => setSelection(s),
        locationLadder: ladder,
      });

      session.navigateToInterchange(focusFor(yrtFinch, ttcUnion));
      flush();
      expect(session.isTemporary()).toBe(true);
      expect(session.displayedAgencyId()).toBe("yrt");

      session.selectAgency("ttc");
      flush();
      expect(session.isTemporary()).toBe(false);
      expect(session.displayedAgencyId()).toBe(session.baseAgency()?.manifest.id);
      expect(selection()).toBe("ttc");
      dispose();
    }));

  describe("AgencySession hold matrix", () => {
    it("starts unresolved when initialized with no point", () =>
      createRoot((dispose) => {
        const providers = makeProviders();
        const ladder = createMockLadder({
          fix: null,
          source: "default",
          statusValue: "idle",
        });
        const session = createAgencySession({
          providers: () => providers,
          selection: () => "auto",
          locationLadder: ladder,
        });

        expect(session.snapshot().agencyId).toBeUndefined();
        expect(session.baseAgency()).toBeUndefined();
        expect(session.displayedAgency()).toBeUndefined();
        session.dispose();
        dispose();
      }));
  });
});
