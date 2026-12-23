// @vitest-environment happy-dom
import { describe, expect, it, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@solidjs/testing-library";
import { UserPreferencesProvider, useUserPreferences } from "~/context/UserPreferencesContext";
import { AgencyPickerSheet, type AgencyPickerViewState } from "~/components/AgencyPickerSheet";
import type { BrowserAgency, Schematic } from "~/agencies/types";
import { withSchematic } from "../helpers/browser-agency";
import type { EffectiveAgencySnapshot } from "~/domain/location/EffectiveAgency";

/**
 * Manual agency picker: a dropdown of labelled sections beneath the header —
 * Automatic, the declared-bound "In your area" agencies, favourites, then the
 * remaining agencies bucketed by declared geography under "Browse by region".
 * Selecting applies immediately and closes.
 */

const { registryMocks } = vi.hoisted(() => {
  // vi.hoisted runs before imports — inline the minimal Schematic
  // rather than calling the shared fixture helper.
  const miniSchematic = {
    viewBoxWidth: 100,
    viewBoxHeight: 100,
    lines: [
      {
        id: "L1",
        name: "Line 1",
        color: "#000000",
        points: [
          { x: 10, y: 10 },
          { x: 90, y: 90 },
        ],
      },
    ],
    stations: [
      { id: "alpha", name: "Alpha", x: 10, y: 10, lines: ["L1"] },
      { id: "beta", name: "Beta", x: 90, y: 90, lines: ["L1"], terminal: true },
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

  const ttc: BrowserAgency = {
    light: { lines: miniSchematic.lines, stationIds: [], stationPoints: [] },
    manifest: {
      id: "ttc",
      name: "TTC",
      locale: "en-CA",
      timezone: "America/Toronto",
      bounds: [{ minLat: 43.58, maxLat: 43.86, minLon: -79.64, maxLon: -79.11 }],
      modes: ["subway"],
      stationService: { routeType: "subway" },
      attribution: {
        name: "City of Toronto Open Data",
        url: "https://open.toronto.ca",
        license: "OGL-Toronto",
      },
      status: "active",
    },
  };
  const go: BrowserAgency = {
    light: { lines: miniSchematic.lines, stationIds: [], stationPoints: [] },
    manifest: {
      id: "go",
      name: "GO Transit",
      locale: "en-CA",
      timezone: "America/Toronto",
      bounds: [{ minLat: 43.25, maxLat: 44.5, minLon: -79.9, maxLon: -78.9 }],
      modes: ["bus", "rail"],
      stationService: { routeType: "rail" },
      attribution: { name: "Metrolinx", url: "https://www.metrolinx.com", license: "OCL" },
      status: "experimental",
    },
  };
  return {
    registryMocks: {
      miniSchematic,
      providers: [ttc, go],
      // Downtown Toronto point matches both; the resolver's smallest-area rule
      // lists TTC first. That snapshot order is the picker's tie-break, not its
      // ranking rule — both agencies here publish no station index to measure.
      agenciesForPoint: (lat: number, lon: number) =>
        lat === 43.6709 && lon === -79.3857 ? [ttc, go] : lat === 44 && lon === -79.5 ? [go] : [],
    },
  };
});

vi.mock("~/agencies/browserRegistry", () => ({
  allProviders: () => registryMocks.providers,
  getAgenciesForPoint: (lat: number, lon: number) => registryMocks.agenciesForPoint(lat, lon),
  getAgencyById: (id: string) => registryMocks.providers.find((p) => p.manifest.id === id),
  getActiveAgency: () =>
    registryMocks.providers.find((p) => p.manifest.status === "active") ??
    registryMocks.providers[0],
}));

const DOWNTOWN = { lat: 43.6709, lon: -79.3857 };

type Point = { lat: number; lon: number };

function snapshotFor(
  declaredCoveringIds: readonly string[],
  point: Point | null,
): EffectiveAgencySnapshot {
  const automaticAgencyId = declaredCoveringIds[0];
  return {
    fix: point ? { latitude: point.lat, longitude: point.lon, timestamp: 0 } : null,
    source: point ? "gps" : "default",
    status: point ? "granted" : "unavailable",
    automaticAgencyId,
    agencyId: automaticAgencyId,
    declaredCoveringIds,
    coveringIds: declaredCoveringIds,
    stationCoveringIds: [],
  };
}

function effectiveAgencyForPoint(point: Point): EffectiveAgencySnapshot {
  return snapshotFor(
    registryMocks.agenciesForPoint(point.lat, point.lon).map((provider) => provider.manifest.id),
    point,
  );
}

function Harness(props: {
  point?: Point | null | undefined;
  /** Declared-bound membership, declared explicitly so ordering fixtures control it. */
  coveringIds?: readonly string[] | undefined;
  onClose?: () => void;
  isOpen?: boolean;
  viewState?: AgencyPickerViewState;
  onSelectAgency?: (selection: "auto" | string) => void;
}) {
  let triggerEl: HTMLButtonElement | undefined;
  const captured: { value?: ReturnType<typeof useUserPreferences> } = {};
  const point = props.point === undefined ? DOWNTOWN : props.point;
  const effectiveAgency = props.coveringIds
    ? snapshotFor(props.coveringIds, point)
    : point
      ? effectiveAgencyForPoint(point)
      : snapshotFor([], null);
  const viewState =
    props.viewState ??
    ({
      persistedSelection: "auto",
      automaticAgencyId: effectiveAgency.automaticAgencyId,
      displayedAgencyId: effectiveAgency.automaticAgencyId,
      isTemporary: false,
    } satisfies AgencyPickerViewState);
  const Capture = () => {
    captured.value = useUserPreferences();
    return null;
  };
  const onSelectAgency =
    props.onSelectAgency ??
    ((selection: "auto" | string) => captured.value?.setPreference("agency", selection));
  render(() => (
    <UserPreferencesProvider>
      <Capture />
      <button
        type="button"
        ref={(el) => {
          triggerEl = el;
        }}
      >
        pill
      </button>
      <AgencyPickerSheet
        isOpen={props.isOpen ?? true}
        onClose={props.onClose ?? (() => {})}
        effectiveAgency={() => effectiveAgency}
        viewState={() => viewState}
        onSelectAgency={onSelectAgency}
        triggerEl={() => triggerEl}
      />
    </UserPreferencesProvider>
  ));
  return {
    captured: captured as { value: ReturnType<typeof useUserPreferences> },
    triggerEl: () => triggerEl,
  };
}

/** A schematic that carries geographic stations, layered onto the shared mini fixture. */
function schematicWithStations(stations: readonly Point[]): Schematic {
  return {
    ...registryMocks.miniSchematic,
    stationIndex: stations.map((station, index) => ({
      id: `s${index}`,
      name: `Station ${index}`,
      lat: station.lat,
      lon: station.lon,
      lines: ["L1"],
      platformIds: [],
    })),
  };
}

function manifestFor(
  id: string,
  name: string,
  modes: BrowserAgency["manifest"]["modes"],
): BrowserAgency["manifest"] {
  return {
    id,
    name,
    locale: "en-CA",
    timezone: "America/Toronto",
    bounds: [],
    modes,
    stationService: {
      routeType:
        modes.find(
          (m): m is "subway" | "rail" | "bus" => m === "subway" || m === "rail" || m === "bus",
        ) ?? "bus",
    },
    attribution: { name: `City of ${name}`, url: "https://example.com", license: "" },
    status: "experimental",
  };
}

/** An agency whose station index is measured against the fix. */
function mappedAgency(
  id: string,
  name: string,
  stations: readonly Point[],
  modes: BrowserAgency["manifest"]["modes"] = ["bus"],
): BrowserAgency {
  return {
    ...withSchematic(schematicWithStations(stations)),
    manifest: manifestFor(id, name, modes),
  };
}

/** An agency with a declared jurisdiction and optional scope, for grouping. */
function regionalAgency(
  id: string,
  name: string,
  jurisdiction: { country: string; region?: string },
  scope?: "regional" | "national" | "international",
): BrowserAgency {
  return {
    manifest: { ...manifestFor(id, name, ["bus"]), jurisdiction, ...(scope ? { scope } : {}) },
  };
}

/** Swaps the catalog for one test, so registration order is the fixture's own. */
async function withProviders(
  providers: BrowserAgency[],
  run: () => Promise<void> | void,
): Promise<void> {
  const previous = registryMocks.providers;
  registryMocks.providers = providers;
  try {
    await run();
  } finally {
    registryMocks.providers = previous;
  }
}

afterEach(cleanup);

describe("AgencyPickerSheet", () => {
  it("shows unresolved Automatic when there is no location match", () => {
    Harness({ point: null });
    expect(screen.getAllByRole("menuitemradio")[0].textContent).toContain("No network resolved");
  });

  it("marks the active selection as checked", () => {
    Harness({ point: DOWNTOWN });
    const rows = screen.getAllByRole("menuitemradio");
    expect(rows[0].getAttribute("aria-checked")).toBe("true");
    expect(rows[1].getAttribute("aria-checked")).toBe("false");
  });

  it("shows no In your area section outside declared bounds", () => {
    Harness({ point: { lat: 0, lon: -30 } });

    expect(screen.queryByRole("group", { name: "In your area" })).toBeNull();
    // Both agencies still render, under the geography disclosures.
    expect(screen.getAllByRole("menuitemradio").length).toBe(3);
  });

  it("applies a pinned selection immediately and closes", () => {
    const onClose = vi.fn();
    const { captured } = Harness({ point: DOWNTOWN, onClose });

    fireEvent.click(screen.getAllByRole("menuitemradio")[2]);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(captured.value.preferences.agency).toBe("go");
  });

  it("dismisses on outside pointerdown but not on the trigger", () => {
    const onClose = vi.fn();
    const { triggerEl } = Harness({ point: DOWNTOWN, onClose });

    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    fireEvent.pointerDown(triggerEl()!);
    expect(onClose).not.toHaveBeenCalled();
  });

  describe("search & favourites", () => {
    it("filters agencies case-insensitively by name or id", async () => {
      // Neither query is answerable from the other field: "transit" is in no
      // id and "kt" is in no name, so each query can only match one of them.
      const CATALOG = [
        mappedAgency("ttc", "TTC", [{ lat: 43.6708, lon: -79.3866 }]),
        mappedAgency("kt", "Kingston Transit", [{ lat: 44.2, lon: -79.6 }]),
      ];
      await withProviders(CATALOG, async () => {
        Harness({ coveringIds: ["ttc", "kt"] });
        await new Promise((r) => setTimeout(r, 20));

        const searchInput = screen.getByPlaceholderText(
          "Search agencies by name or city...",
        ) as HTMLInputElement;
        expect(searchInput).toBeDefined();

        // A lowercase query against a mixed-case name.
        await fireEvent.input(searchInput, { target: { value: "transit" } });

        expect(screen.getByText("Matching Agencies (1)")).toBeDefined();
        expect(screen.getByText("Kingston Transit")).toBeDefined();
        expect(screen.queryByText("TTC")).toBeNull();

        await fireEvent.input(searchInput, { target: { value: "kt" } });

        expect(screen.getByText("Matching Agencies (1)")).toBeDefined();
        expect(screen.getByText("Kingston Transit")).toBeDefined();
        expect(screen.queryByText("TTC")).toBeNull();
      });
    });

    it("selects top match on Enter and closes the picker", async () => {
      const onClose = vi.fn();
      const { captured } = Harness({ point: DOWNTOWN, onClose });
      await new Promise((r) => setTimeout(r, 20));

      const searchInput = screen.getByPlaceholderText(
        "Search agencies by name or city...",
      ) as HTMLInputElement;
      await fireEvent.input(searchInput, { target: { value: "go" } });

      await fireEvent.keyDown(searchInput, { key: "Enter" });

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(captured.value.preferences.agency).toBe("go");
    });

    it("closes on Escape key when open", async () => {
      const onClose = vi.fn();
      Harness({ point: DOWNTOWN, onClose });
      await new Promise((r) => setTimeout(r, 20));

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("toggles favourite agency via star button without closing the picker", async () => {
      const onClose = vi.fn();
      const { captured } = Harness({ point: DOWNTOWN, onClose });
      await new Promise((r) => setTimeout(r, 20));

      const starButton = screen.getByLabelText("Add GO Transit to favourites");
      expect(starButton.getAttribute("aria-pressed")).toBe("false");

      await fireEvent.click(starButton);

      // Does not close picker
      expect(onClose).not.toHaveBeenCalled();
      expect(captured.value.preferences.favouriteAgencies).toEqual(["go"]);
      expect(screen.getByLabelText("Remove GO Transit from favourites")).toBeDefined();

      // Keyboard activation on star button does not trigger parent row selection
      const removeButton = screen.getByLabelText("Remove GO Transit from favourites");
      await fireEvent.keyDown(removeButton, { key: "Enter" });
      expect(onClose).not.toHaveBeenCalled();

      // Toggle off
      await fireEvent.click(removeButton);
      expect(captured.value.preferences.favouriteAgencies).toEqual([]);
    });

    it("keeps declared-bound agencies ahead of favourites", async () => {
      Harness({ point: DOWNTOWN });
      await new Promise((r) => setTimeout(r, 20));

      // Favourite GO Transit
      const starButton = screen.getByLabelText("Add GO Transit to favourites");
      await fireEvent.click(starButton);

      // A declared-bound agency stays inside In your area rather than floating
      // into the favourites section; GO Transit is itself declared bound.
      const rows = screen.getAllByRole("menuitemradio");
      expect(rows[0].textContent).toContain("Automatic");
      expect(rows[1].textContent).toContain("TTC");
      expect(rows[2].textContent).toContain("GO Transit");
      expect(screen.queryByRole("group", { name: "Favourites" })).toBeNull();
    });
  });

  describe("geographic grouping", () => {
    const CATALOG = [
      regionalAgency("ont", "Ontario Local", { country: "ca", region: "on" }),
      regionalAgency("coast", "Coastal Transit", { country: "ca", region: "bc" }),
      regionalAgency("empire", "Empire Transit", { country: "us", region: "ny" }),
      regionalAgency("c2c", "Coast to Coast", { country: "ca" }, "national"),
    ];

    it("nests regions and nationwide agencies under their countries", async () => {
      await withProviders(CATALOG, async () => {
        Harness({ point: null, coveringIds: [] });

        // Countries own their regional and nationwide disclosures.
        expect(
          screen.getAllByRole("button", { expanded: true }).map((node) => node.textContent),
        ).toEqual([
          expect.stringMatching(/Canada\s*3$/),
          expect.stringContaining("British Columbia"),
          expect.stringContaining("Ontario"),
          expect.stringContaining("Nationwide"),
          expect.stringMatching(/United States\s*1$/),
          expect.stringContaining("New York"),
        ]);
      });
    });
  });
});
