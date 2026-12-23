// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, cleanup, fireEvent as baseFireEvent, within } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import type { RouteEnlargeRequest } from "~/lib/routeTrackingLifecycle";
import type { FreshnessState } from "~/agencies/types";

const fireEvent = new Proxy(baseFireEvent, {
  get(target, prop, receiver) {
    const orig = Reflect.get(target, prop, receiver);
    if (typeof orig === "function") {
      return (...args: unknown[]) => {
        const result = (orig as Function).apply(target, args);
        flush();
        return result;
      };
    }
    return orig;
  },
});

vi.mock("~/components/nearby/NearbyFloatingPill", () => ({
  NearbyFloatingPill: (props: { onEnlargeRoute?: (request: RouteEnlargeRequest) => void }) => (
    <button
      type="button"
      aria-label="Enlarge test route"
      onClick={() =>
        props.onEnlargeRoute?.({
          agencyId: "sample",
          routeId: "504",
          directionId: 0,
          stopId: "king",
        })
      }
    />
  ),
}));
import { makeTestNetwork, makeTestProvider } from "../helpers/agency-fixtures";

import {
  deriveMapProjection,
  buildMapModel,
  type MapProjection,
  type StatusOverlaySegment,
} from "~/core/map";
import { NetworkMap } from "~/components/map/NetworkMap";
import { StatusSegmentPath } from "~/components/map/StatusSegmentPath";
import {
  NearbyCoordinationProvider,
  createNearbyCoordination,
} from "~/context/NearbyCoordinationContext";
import { createNearbyFocusAdapter } from "~/components/nearby/nearbyFocus";
import { createShellSession } from "~/lib/shellSession";
import { UserPreferencesProvider } from "~/context/UserPreferencesContext";
import { AgencySessionProvider } from "~/context/AgencySessionContext";
import { createMockAgencySession } from "../helpers/mockAgencySession";
import { stubInitialResizeObserver } from "../helpers/resize-observer";

const sampleSchematic = makeTestNetwork();
const sampleProvider = makeTestProvider({}, sampleSchematic);

beforeEach(() => {
  // Station hover warms the departures cache. The hook's HTTP behavior is
  // covered in use-station-departures.test.tsx; keep this map suite offline.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => [] }) as Response),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sampleTopology = buildMapModel(sampleSchematic);

// Live-sheet projection: one reduced-speed zone on Line 1 between West
// and Hub, built through the public snapshot interpreter.
const westLawrenceRsz = deriveMapProjection(
  {
    agencyId: "sample",
    generatedAt: 0,
    freshness: "live",
    alerts: [
      {
        id: "rsz-west-hub",
        kind: "slow-service",
        severity: "degraded",
        lifecycle: "active",
        scope: "segment",
        affectedLineIds: ["1"],
        fromStation: { stationId: "west", stationName: "West" },
        toStation: { stationId: "hub", stationName: "Hub" },
        title: "Reduced speed zone",
        description: "Reduced speed zone",
        startsAt: 0,
        updatedAt: 0,
      },
    ],
  },
  sampleTopology,
);

const projection = westLawrenceRsz;
const fullInterchangeBadgeVisibility = () => "full" as const;

const segmentOnLine1: StatusOverlaySegment = {
  id: "seg-line1-union-stgeorge",
  kind: "rsz",
  lineId: "1",
  lineName: "Line 1",
  lineColor: "#000000",
  fromStation: "Union",
  toStation: "St. George",
  note: "",
  pathD: "M 10 10 L 20 20",
  midpoint: { x: 15, y: 15 },
};

function hasDirectTitle(g: SVGGElement): boolean {
  return Array.from(g.children).some((child) => child.localName === "title");
}

function groupWithTitle(container: HTMLElement, text: string): SVGGElement | undefined {
  return Array.from(container.querySelectorAll("g")).find(
    (g) => hasDirectTitle(g) && g.querySelector("title")?.textContent?.includes(text),
  );
}

function strokeOpacities(g: SVGGElement): string[] {
  return Array.from(g.querySelectorAll("path"))
    .filter((path) => path.getAttribute("stroke") !== "transparent")
    .map((path) => path.getAttribute("opacity") ?? "")
    .sort();
}

function stubElementRect(width = 1200, height = 800): void {
  // Happy DOM does not deliver the browser's initial ResizeObserver event.
  stubInitialResizeObserver(width, height);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        width,
        height,
        left: 0,
        top: 0,
        right: width,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect,
  );
}

function makeCoordination() {
  const session = createShellSession();
  return createNearbyCoordination(session, createNearbyFocusAdapter());
}

function mountMap(provider = sampleProvider) {
  const session = createShellSession();
  const coordination = createNearbyCoordination(session, createNearbyFocusAdapter());
  const ui = render(() => (
    <UserPreferencesProvider>
      <AgencySessionProvider session={createMockAgencySession({ agencyId: "sample" })}>
        <NearbyCoordinationProvider value={coordination}>
          <NetworkMap
            provider={provider}
            projection={projection}
            alertsFreshness="live"
            interchangeBadgeVisibility={fullInterchangeBadgeVisibility}
            onTemporaryAgencyView={() => {}}
          />
        </NearbyCoordinationProvider>
      </AgencySessionProvider>
    </UserPreferencesProvider>
  ));
  return { setNearbyOpen: session.setNearbyOpen, ...ui };
}

function mountEvidenceMap(
  projection: MapProjection,
  alertsFreshness: () => FreshnessState | undefined,
) {
  stubElementRect();
  return render(() => (
    <UserPreferencesProvider>
      <AgencySessionProvider session={createMockAgencySession({ agencyId: "sample" })}>
        <NearbyCoordinationProvider value={makeCoordination()}>
          <NetworkMap
            provider={{ ...sampleProvider, hasLiveAlerts: true }}
            projection={projection}
            alerts={[]}
            alertsFreshness={alertsFreshness()}
            interchangeBadgeVisibility={fullInterchangeBadgeVisibility}
            onTemporaryAgencyView={() => {}}
          />
        </NearbyCoordinationProvider>
      </AgencySessionProvider>
    </UserPreferencesProvider>
  ));
}

describe("NetworkMap station status evidence", () => {
  it.each([
    ["recent", "Normal service", "Normal Service"],
    ["stale", "Service alerts may be out of date", "Service alerts may be out of date"],
  ] as const)(
    "describes a station from an empty %s snapshot",
    async (state, tooltipStatus, cardStatus) => {
      const [freshness, setFreshness] = createSignal<FreshnessState | undefined>("live");
      const ui = mountEvidenceMap(deriveMapProjection(null, sampleTopology), freshness);
      const marker = ui.getByRole("button", { name: /^West station,/ });

      setFreshness(state);
      flush();
      expect(marker.textContent).toContain(tooltipStatus);
      const clear = state === "recent";
      expect(marker.textContent?.includes("Normal service")).toBe(clear);

      fireEvent.click(marker);
      const card = await ui.findByRole("dialog", { name: "West station details" });
      expect(within(card).getByText(cardStatus)).toBeDefined();
      expect(within(card).queryByText("Normal Service") !== null).toBe(clear);
    },
  );

  it.each([
    ["stale", "degraded", "Delays reported"],
    ["unavailable", "severe", "Severe disruption"],
  ] as const)(
    "keeps a known disruption on a %s snapshot with a %s station",
    (state, severity, disruption) => {
      const ui = mountEvidenceMap(
        {
          ...deriveMapProjection(null, sampleTopology),
          stationSeverities: new Map([["west", severity]]),
        },
        () => state,
      );
      const marker = ui.getByRole("button", { name: /^West station,/ });

      expect(marker.textContent).toContain(disruption);
      expect(marker.textContent).not.toContain("may be out of date");
      expect(marker.textContent).not.toContain("Live alerts unavailable");
    },
  );
});

describe("StatusSegmentPath slow-zone styling", () => {
  it("delay segment -> delays keep the thick solid warning stroke with halo", () => {
    const kind = "delay" as const;

    const { container } = render(() => (
      <StatusSegmentPath
        segment={{ ...segmentOnLine1, id: `${kind}-style`, kind }}
        isSelected={() => false}
        onToggle={() => {}}
      />
    ));

    const strokes = Array.from(container.querySelectorAll("path")).filter(
      (path) => path.getAttribute("stroke") !== "transparent",
    );
    expect(strokes).toHaveLength(1 + 1);

    const core = strokes.at(-1)!;
    expect(core.getAttribute("stroke-width")).toBe("12");
    expect(core.getAttribute("stroke-dasharray")).toBe(null);
    expect(core.getAttribute("opacity")).toBe("0.9");
  });
});

describe("NetworkMap selected-line dimming end-to-end", () => {
  it("clicking Line 2 dims Line 1's static slow-zone segment along with its line", () => {
    const { container } = render(() => (
      <UserPreferencesProvider>
        <AgencySessionProvider session={createMockAgencySession({ agencyId: "sample" })}>
          <NearbyCoordinationProvider value={makeCoordination()}>
            <NetworkMap
              provider={sampleProvider}
              projection={projection}
              alertsFreshness="live"
              interchangeBadgeVisibility={fullInterchangeBadgeVisibility}
              onTemporaryAgencyView={() => {}}
            />
          </NearbyCoordinationProvider>
        </AgencySessionProvider>
      </UserPreferencesProvider>
    ));

    const rszGroup = groupWithTitle(container, "West to Hub");
    expect(rszGroup).toBeDefined();
    expect(strokeOpacities(rszGroup!)).toEqual(["0.9"]);

    const line1 = groupWithTitle(container, "Line 1");
    const line2 = groupWithTitle(container, "Line 2");
    expect(line1).toBeDefined();
    expect(line2).toBeDefined();

    fireEvent.click(line2!);

    expect(strokeOpacities(rszGroup!)).toEqual(["0"]);
    expect(strokeOpacities(line1!)).toEqual(["0.2"]);
    expect(strokeOpacities(line2!)).toEqual(["0.35", "0.95"]);
  });
});

describe("NetworkMap nearby coordination", () => {
  it("keeps the NetworkMap mounted while Nearby opens", async () => {
    stubElementRect();
    const { container, setNearbyOpen } = mountMap();
    const map = () => container.querySelector('[role="group"][aria-label$="network map"]');

    expect(map()).not.toBeNull();

    setNearbyOpen(true);
    await Promise.resolve();

    expect(map()).not.toBeNull();
  });
});
