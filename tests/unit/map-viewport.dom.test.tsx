// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { flush } from "solid-js";
import { render, cleanup } from "@solidjs/testing-library";
import type { MapViewportConfig } from "~/components/map/viewport";
import { createMapViewport } from "~/components/map/viewport";
import { computeZoomAtPoint } from "~/components/map/viewport/transform";
import { buildMapModel } from "~/core/map";
import { makeTestSchematic } from "../helpers/agency-fixtures";
import type { RouteShape, SurfaceStop } from "~/domain/surface/types";

type Viewport = ReturnType<typeof createMapViewport>;
const testTopology = buildMapModel(makeTestSchematic());
const testCamera = testTopology.camera;

let fireContainerResize: ((width: number, height: number) => void) | undefined;
let initialResizeSize = { width: 1200, height: 800 };

class FakeResizeObserver {
  private disconnected = false;
  private emit: (width: number, height: number) => void;

  constructor(callback: ResizeObserverCallback) {
    this.emit = fireContainerResize = (width, height) => {
      callback(
        [
          {
            contentRect: {
              width,
              height,
              x: 0,
              y: 0,
              top: 0,
              left: 0,
              right: width,
              bottom: height,
            },
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
      flush();
    };
  }

  observe(): void {
    const size = initialResizeSize;
    queueMicrotask(() => {
      if (!this.disconnected) this.emit(size.width, size.height);
    });
  }

  unobserve(): void {}

  disconnect(): void {
    this.disconnected = true;
  }
}

vi.stubGlobal("ResizeObserver", FakeResizeObserver);

const FIT_CONFIG: MapViewportConfig = {
  viewBoxWidth: 1000,
  viewBoxHeight: 500,
  minZoom: 0.5,
  maxZoom: 4,
  initialZoom: 1,
  initialPan: { x: 0, y: 0 },
  fitTransform: (width, height) => ({
    zoom: Math.min(width / 1000, height / 500),
    pan: { x: 0, y: 0 },
  }),
};

const routeShape = (directionId: number): RouteShape => ({
  id: `504_${directionId}`,
  routeId: "504",
  directionId,
  headsign: directionId === 0 ? "Eastbound" : "Westbound",
  polyline: "",
  minLat: 43.65,
  maxLat: 43.69,
  minLon: -79.47,
  maxLon: -79.3,
  pointCount: 2,
});

const routeStops: SurfaceStop[] = [
  {
    id: "west",
    name: "West",
    lat: 43.654,
    lon: -79.467,
    wheelchair: 1,
    routes: ["504"],
  },
  {
    id: "east",
    name: "East",
    lat: 43.689,
    lon: -79.3015,
    wheelchair: 1,
    routes: ["504"],
  },
];

function routeConfig(prefersReducedMotion: () => boolean): MapViewportConfig {
  return {
    ...FIT_CONFIG,
    geometry: testTopology.geometry,
    getFraming: (bounds, size) => testCamera.computeTargetViewport(bounds, size),
    prefersReducedMotion,
  };
}

function stubElementRect(width = 1200, height = 800): void {
  initialResizeSize = { width, height };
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

async function mountViewport(config: MapViewportConfig = FIT_CONFIG): Promise<Viewport> {
  stubElementRect();
  const host = document.createElement("div");
  document.body.append(host);
  let viewport: Viewport | undefined;
  render(() => {
    viewport = createMapViewport(() => host, config);
    return null;
  });
  const captured = viewport!;
  await vi.waitFor(() => expect(captured.isReady()).toBe(true));
  return captured;
}

beforeEach(() => {
  initialResizeSize = { width: 1200, height: 800 };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("createMapViewport — manual-transform bookkeeping", () => {
  it("zooms at the wheel position and marks the camera manual", async () => {
    stubElementRect();
    const host = document.createElement("div");
    document.body.append(host);
    let viewport: Viewport | undefined;
    render(() => {
      viewport = createMapViewport(() => host, FIT_CONFIG);
      return null;
    });
    await vi.waitFor(() => expect(viewport!.isReady()).toBe(true));
    const before = viewport!.zoom();

    host.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: 500, clientY: 300 }));

    expect(viewport!.zoom()).toBeGreaterThan(before);
    expect(viewport!.hasManualTransform()).toBe(true);
  });

  it("keeps resize auto-refit active after programmatic setCamera writes", async () => {
    const viewport = await mountViewport();

    viewport.setCamera({ zoom: 2, pan: { x: 40, y: 12 } });

    expect(viewport.zoom()).toBe(2);
    expect(viewport.hasManualTransform()).toBe(false);

    fireContainerResize!(600, 400);

    expect(viewport.zoom()).toBe(0.6);
  });

  it("disables resize auto-refit once the user gestures the camera", async () => {
    const viewport = await mountViewport();

    viewport.zoomFromCenter(2);
    const zoomAfterGesture = viewport.zoom();

    fireContainerResize!(600, 400);

    expect(viewport.hasManualTransform()).toBe(true);
    expect(viewport.zoom()).toBe(zoomAfterGesture);
  });

  it("centers a destination station without changing the current zoom", async () => {
    const viewport = await mountViewport();
    viewport.setZoom(2);

    viewport.centerOnPoint({ x: 300, y: 100 });

    expect(viewport.zoom()).toBe(2);
    expect(viewport.pan()).toEqual({ x: -100, y: 50 });
    expect(viewport.hasManualTransform()).toBe(true);
  });

  it("places a destination station at an existing container position without changing zoom", async () => {
    const viewport = await mountViewport();
    viewport.setZoom(2);

    viewport.placePointAtContainerPoint({ x: 300, y: 100 }, { x: 420, y: 260 });

    expect(viewport.zoom()).toBe(2);
    expect(viewport.pan().x).toBeCloseTo(-250);
    expect(viewport.pan().y).toBeCloseTo(-66.6666667);
    expect(viewport.hasManualTransform()).toBe(true);
  });

  it("pans through the pointer down, move, and up lifecycle", async () => {
    vi.useFakeTimers();
    const viewport = await mountViewport();
    const host = document.createElement("div");

    viewport.pointerHandlers.onPointerDown({
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 100,
      clientY: 100,
      currentTarget: host,
    } as unknown as PointerEvent);
    viewport.pointerHandlers.onPointerMove({
      pointerId: 1,
      clientX: 140,
      clientY: 130,
      currentTarget: host,
    } as unknown as PointerEvent);
    vi.advanceTimersByTime(20);

    expect(viewport.isDragging()).toBe(true);
    expect(viewport.hasMovedDistance()).toBe(true);
    expect(viewport.pan()).not.toEqual({ x: 0, y: 0 });

    viewport.pointerHandlers.onPointerUp({
      pointerId: 1,
      clientX: 140,
      clientY: 130,
      currentTarget: host,
    } as unknown as PointerEvent);

    expect(viewport.isDragging()).toBe(false);
  });
});

describe("createMapViewport — targeted route lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resetViewport cancels active framing before restoring the fit", async () => {
    vi.useFakeTimers();
    const viewport = await mountViewport(routeConfig(() => false));
    viewport.frameRoute(routeShape(0), routeStops);
    expect(viewport.isAnimating()).toBe(true);

    viewport.resetViewport();

    expect(viewport.isAnimating()).toBe(false);
    expect(viewport.zoom()).toBe(1.2);
  });

  it("animates for 400ms, converges to the fit camera, and exposes cancellation", async () => {
    vi.useFakeTimers();
    const viewport = await mountViewport(routeConfig(() => false));
    const expected = testCamera.computeTargetViewport(
      testTopology.geometry.computeRouteBoundingBox(
        testTopology.geometry.extractRouteMapPoints(routeShape(1), routeStops),
      ),
      viewport.containerSize(),
    );

    viewport.frameRoute(routeShape(1), routeStops);
    expect(viewport.isAnimating()).toBe(true);
    vi.advanceTimersByTime(420);

    expect(viewport.isAnimating()).toBe(false);
    expect(viewport.zoom()).toBeCloseTo(expected!.zoom);
    expect(viewport.pan()).toEqual(expected!.pan);

    viewport.frameRoute(routeShape(0), routeStops);
    expect(viewport.isAnimating()).toBe(true);
    viewport.setZoom(viewport.zoom() + 0.1);
    expect(viewport.isAnimating()).toBe(false);
  });
});

describe("computeZoomAtPoint", () => {
  it("honors letterboxed placement when converting the anchor into map space", () => {
    const placement = { scale: 2, offsetX: 100, offsetY: 50 };
    const camera = { zoom: 1, pan: { x: 0, y: 0 } };

    const next = computeZoomAtPoint({
      camera,
      factor: 3,
      containerPoint: { x: 200, y: 150 },
      placement,
      minZoom: 0.5,
      maxZoom: 8,
    })!;

    expect(next.zoom).toBe(3);
    expect(next.pan.x).toBeCloseTo(50 - 3 * (50 - 0));
    expect(next.pan.y).toBeCloseTo(50 - 3 * (50 - 0));
  });
});
