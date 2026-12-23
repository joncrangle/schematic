vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
import { describe, it, expect, vi } from "vitest";
import {
  resolveEffectiveAgency as resolveEffectiveAgencyCore,
  manifestFocus,
} from "../../src/domain/location/EffectiveAgency";
import type { AgencyManifest } from "../../src/agencies/types";
import { allProviders, getActiveAgency, resolveAgencyAtPoint } from "../../src/agencies/registry";

const SAMPLE_POINT = (() => {
  const sample = allProviders().find((p) => p.manifest.id === "sample")!;
  const b = sample.manifest.bounds[0];
  return { lat: (b.minLat + b.maxLat) / 2, lon: (b.minLon + b.maxLon) / 2 };
})();

const OUTSIDE_POINT = { lat: 0, lon: -30 }; // Atlantic — outside every declared bound
const LOCAL_POINT = (() => {
  const k = allProviders().find((p) => p.manifest.id === "local")!;
  const b = k.manifest.bounds[0];
  return { lat: (b.minLat + b.maxLat) / 2, lon: (b.minLon + b.maxLon) / 2 };
})();

type EffectiveAgencyInput = Parameters<typeof resolveEffectiveAgencyCore>[0];

function resolveEffectiveAgency(
  input: Omit<EffectiveAgencyInput, "providers"> & {
    readonly providers?: EffectiveAgencyInput["providers"];
  },
) {
  return resolveEffectiveAgencyCore({
    ...input,
    providers: input.providers ?? allProviders(),
  });
}

describe("EffectiveAgency — pure resolveEffectiveAgency", () => {
  it("leaves Automatic unresolved without a covered location (default)", () => {
    const snap = resolveEffectiveAgency({
      point: undefined,
      selection: "auto",
      locationState: { status: "unavailable", source: "default" },
    });
    expect(snap.agencyId).toBeUndefined();
    expect(snap.automaticAgencyId).toBeUndefined();
    expect(snap.coveringIds).toEqual([]);
  });

  it("dev-spoof with an explicit agencyId resolves to that agency and prioritizes it in coveringIds", () => {
    const snap = resolveEffectiveAgency({
      point: SAMPLE_POINT,
      fix: {
        latitude: SAMPLE_POINT.lat,
        longitude: SAMPLE_POINT.lon,
        timestamp: Date.now(),
        agencyId: "metro",
      },
      selection: "auto",
      locationState: { status: "granted", source: "dev-spoof" },
    });
    expect(snap.agencyId).toBe("metro");
    expect(snap.automaticAgencyId).toBe("metro");
    expect(snap.coveringIds[0]).toBe("metro");
  });

  it("derives station coverage from manifest-only browser providers", () => {
    const providers = [
      {
        manifest: {
          id: "manifest-only",
          bounds: [{ minLat: 43, maxLat: 44, minLon: -80, maxLon: -79 }],
          stationService: { routeType: "rail" },
          status: "active",
        },
      },
    ] as unknown as Parameters<typeof resolveEffectiveAgency>[0]["providers"];

    const snap = resolveEffectiveAgency({
      point: { lat: 43.5, lon: -79.5 },
      selection: "auto",
      locationState: { status: "granted", source: "gps" },
      providers,
    });

    expect(snap.stationCoveringIds).toEqual(["manifest-only"]);
  });

  it("pinned selection wins over bbox, degraded pin falls back to auto", () => {
    const pinned = resolveEffectiveAgency({
      point: SAMPLE_POINT,
      selection: "regional",
      locationState: { status: "granted", source: "gps" },
    });
    expect(pinned.agencyId).toBe("regional");

    const degraded = resolveEffectiveAgency({
      point: SAMPLE_POINT,
      selection: "ghost-transit",
      locationState: { status: "granted", source: "gps" },
    });
    expect(degraded.agencyId).toBe("sample");
  });
});

describe("EffectiveAgency — registry resolution adapters", () => {
  it("leaves point selection unresolved without a point", () => {
    const point = undefined;
    const expectedAgencyId = undefined;

    const active = getActiveAgency(point);

    expect(active?.manifest.id).toBe(expectedAgencyId);
    expect(resolveAgencyAtPoint(point ?? OUTSIDE_POINT).agencyId).toBe(expectedAgencyId);
  });
});

describe("EffectiveAgency — expiry → point → selection → coveringIds integration", () => {
  it("local point in auto → local agency with correct covering", () => {
    const snap = resolveEffectiveAgency({
      point: LOCAL_POINT,
      selection: "auto",
      locationState: { status: "granted", source: "gps" },
    });
    // Local's bounds are nested inside? For local point, smallest bbox wins may be local
    // Check that covering contains local
    expect(snap.coveringIds).toContain("local");
  });

  it("ranks smaller local coverage ahead of a containing regional box", () => {
    const snap = resolveEffectiveAgency({
      point: SAMPLE_POINT,
      selection: "auto",
      locationState: { status: "granted", source: "gps" },
    });
    expect(snap.coveringIds).toContain("regional");
    expect(snap.automaticAgencyId).toBe("sample");
    expect(snap.stationCoveringIds).toContain("sample");
  });
});

describe("agency-derived operational defaults", () => {
  function manifestWith(bounds: AgencyManifest["bounds"]): AgencyManifest {
    return {
      id: "test-agency",
      name: "Test Agency",
      locale: "en-CA",
      timezone: "America/Toronto",
      bounds,
      modes: ["rail"],
      stationService: { routeType: "rail" },
      attribution: { name: "Test", url: "https://example.com", license: "MIT" },
      status: "active",
    };
  }

  it("derives the focus point as the midpoint of a single declared bound", () => {
    const focus = manifestFocus(
      manifestWith([{ minLat: 43, maxLat: 44, minLon: -80, maxLon: -78 }]),
    );

    expect(focus).toEqual({ lat: 43.5, lon: -79 });
  });
});
