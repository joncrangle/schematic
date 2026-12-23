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

import { deriveMapProjection, buildMapModel, type MapProjection } from "~/core/map";
import { NetworkMap } from "~/components/map/NetworkMap";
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

const fullInterchangeBadgeVisibility = () => "full" as const;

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
