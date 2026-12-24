// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, createSignal, flush } from "solid-js";
import { queryClient } from "~/lib/queryClient";
import {
  ROUTE_TRACKING_KEY,
  ROUTE_TRACKING_RENEWAL_MS,
  acquireRouteTracking,
  useTargetedRouteTracking,
  type RouteEnlargeRequest,
} from "~/lib/routeTrackingLifecycle";
import { fetchRouteTracking } from "~/services/surface/SurfaceClient";
import type { RouteTrackingData } from "~/domain/surface/types";
import type { UiLocale } from "~/domain/locale";

let readLocale: () => UiLocale = () => "en-CA";
vi.mock("~/i18n/I18nContext", () => ({ useI18n: () => ({ locale: () => readLocale() }) }));

vi.mock("~/services/surface/SurfaceClient", () => ({
  fetchRouteTracking: vi.fn(),
}));

const fetchRouteTrackingMock = vi.mocked(fetchRouteTracking);

const makeTrackingData = (vehicleId: string): RouteTrackingData => ({
  route: {
    id: "504",
    shortName: "504",
    longName: "King",
    routeType: "streetcar",
    color: "#da251d",
    textColor: "#ffffff",
  },
  shape: {
    id: `504_0_${vehicleId}`,
    routeId: "504",
    directionId: 0,
    headsign: "Eastbound to Broadview Station",
    polyline: "[]",
    minLat: 43.6,
    maxLat: 43.7,
    minLon: -79.5,
    maxLon: -79.3,
    pointCount: 2,
  },
  stops: [],
  vehicles: [
    {
      vehicleId,
      routeId: "504",
      directionId: 0,
      latitude: 43.64,
      longitude: -79.4,
      timestamp: Date.now(),
    },
  ],
  alerts: [],
});

const makeTransitionData = (name: string, directionId = 0): RouteTrackingData => ({
  route: {
    id: "R1",
    shortName: "R1",
    longName: name,
    routeType: "bus",
    color: "#123456",
    textColor: "#ffffff",
  },
  shape: {
    id: `shape-${name}`,
    routeId: "R1",
    directionId,
    headsign: "East",
    polyline: "[]",
    minLat: 43,
    maxLat: 44,
    minLon: -80,
    maxLon: -79,
    pointCount: 2,
  },
  stops: [],
  vehicles: [],
  alerts: [],
});

/** Drain pending promise chains (server-function dispatch -> cache -> signal). */
const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
};

beforeEach(() => {
  readLocale = () => "en-CA";
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  queryClient.clear();
  fetchRouteTrackingMock.mockReset();
});

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
});

describe("routeTrackingLifecycle", () => {
  it("delivers the first arrival once when a renewal succeeds after a failed prime", async () => {
    fetchRouteTrackingMock.mockRejectedValue(new Error("RPC down"));
    const arrival = vi.fn();
    const handle = acquireRouteTracking(
      { agencyId: "alpha", routeId: "R1", directionId: 0 },
      arrival,
    );
    await vi.advanceTimersByTimeAsync(ROUTE_TRACKING_RENEWAL_MS / 2);
    const first = makeTransitionData("First route");
    fetchRouteTrackingMock.mockResolvedValue(first);
    await vi.advanceTimersByTimeAsync(ROUTE_TRACKING_RENEWAL_MS);
    fetchRouteTrackingMock.mockResolvedValue(makeTransitionData("Later route"));
    await vi.advanceTimersByTimeAsync(ROUTE_TRACKING_RENEWAL_MS);
    expect(arrival).toHaveBeenCalledExactlyOnceWith(first);
    handle.release();
  });

  it("never holds another agency's identically numbered route while retargeting", async () => {
    const alpha = makeTransitionData("Alpha route");
    queryClient.setQueryData(ROUTE_TRACKING_KEY("alpha", "R1", 0), alpha);
    fetchRouteTrackingMock.mockReturnValue(new Promise(() => {}));
    const { tracking, setTarget, dispose } = createRoot((dispose) => {
      const [target, setTarget] = createSignal<RouteEnlargeRequest | null>({
        agencyId: "alpha",
        routeId: "R1",
        directionId: 0,
      });
      return { tracking: useTargetedRouteTracking(target), setTarget, dispose };
    });
    try {
      expect(tracking.data()).toBe(alpha);
      const arrival = vi.fn();
      const unsubscribe = tracking.onDataArrival(arrival);
      setTarget({ agencyId: "beta", routeId: "R1", directionId: 0 });
      flush();
      expect(tracking.data()).toBeNull();
      expect(tracking.selectedDirectionId?.()).toBe(0);
      expect(tracking.selectedRouteId?.()).toBe("R1");
      expect(tracking.selectedAgencyId?.()).toBe("beta");
      const beta = makeTransitionData("Beta route");
      queryClient.setQueryData(ROUTE_TRACKING_KEY("beta", "R1", 0), beta);
      flush();
      expect(tracking.data()).toBe(beta);
      expect(arrival).toHaveBeenLastCalledWith(beta);
      unsubscribe();
    } finally {
      dispose();
    }
  });

  it("keeps the last good snapshot when renewals fail", async () => {
    const good = makeTrackingData("good");
    queryClient.setQueryData(ROUTE_TRACKING_KEY("ttc", "504", 0), good);
    fetchRouteTrackingMock.mockRejectedValue(new Error("RPC down"));

    const handle = acquireRouteTracking({ agencyId: "ttc", routeId: "504", directionId: 0 });
    // Fresh seed skips the prime; accessor sees the cached snapshot instantly.
    expect(handle.data()).toBe(good);
    expect(fetchRouteTrackingMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(ROUTE_TRACKING_RENEWAL_MS * 3);
    await flushMicrotasks();
    expect(handle.data()).toBe(good);

    handle.release();
  });

  it("pauses renewal while the page is hidden and refreshes once on return", async () => {
    fetchRouteTrackingMock.mockResolvedValue(makeTrackingData("v1"));
    const handle = acquireRouteTracking({ agencyId: "ttc", routeId: "504", directionId: 0 });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(fetchRouteTrackingMock).toHaveBeenCalledTimes(1);

    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(ROUTE_TRACKING_RENEWAL_MS * 6);
    await flushMicrotasks();
    expect(fetchRouteTrackingMock).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(fetchRouteTrackingMock).toHaveBeenCalledTimes(2);

    visibility.mockRestore();
    handle.release();
  });
});
