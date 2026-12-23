// @vitest-environment happy-dom
import { countries } from "../helpers/coverage-countries";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { flush } from "solid-js";
import type { BrowserAgency } from "~/agencies/types";
import {
  buildCoverageAgencies,
  buildCoverageView,
  createProjection,
} from "~/components/network-coverage/coverageModel";
import { NetworkCoverage } from "~/components/network-coverage/NetworkCoverage";
import { makeTestProvider } from "../helpers/agency-fixtures";

class FakeResizeObserver {
  private disconnected = false;
  private readonly emit: (width: number, height: number) => void;

  constructor(callback: ResizeObserverCallback) {
    this.emit = (width, height) => {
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
    queueMicrotask(() => {
      if (!this.disconnected) this.emit(1200, 800);
    });
  }

  unobserve(): void {}

  disconnect(): void {
    this.disconnected = true;
  }
}

function browserAgency(overrides: Parameters<typeof makeTestProvider>[0]): BrowserAgency {
  const provider = makeTestProvider(overrides);
  return { manifest: provider.manifest, brandColor: provider.manifest.brandColor };
}

const providers = [
  browserAgency({
    id: "active",
    name: "Active Transit",
    shortName: "AT",
    status: "active",
    scope: "regional",
    brandColor: "#123456",
    bounds: [{ minLat: 43, maxLat: 44, minLon: -80, maxLon: -79 }],
    modes: ["subway"],
  }),
  browserAgency({
    id: "experimental",
    name: "Experimental Transit",
    shortName: "ET",
    status: "experimental",
    scope: "regional",
    brandColor: "#654321",
    bounds: [{ minLat: 45, maxLat: 46, minLon: -76, maxLon: -75 }],
    modes: ["bus"],
    stationService: { routeType: "bus" },
  }),
];

const originalAnimate = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "animate");

describe("NetworkCoverage", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () =>
        ({
          width: 1200,
          height: 800,
          left: 0,
          top: 0,
          right: 1200,
          bottom: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalAnimate)
      Object.defineProperty(HTMLDialogElement.prototype, "animate", originalAnimate);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, "animate");
  });

  it("rests inactive coverage halos only while a gesture moves the camera", async () => {
    const { container } = render(() => (
      <NetworkCoverage
        countries={countries}
        providers={providers}
        currentAgencyId={undefined}
        onClose={() => {}}
      />
    ));
    const haloVisibility = (name: string) =>
      [...container.querySelectorAll("svg title")]
        .find((title) => title.textContent === name && title.parentElement?.querySelector("path"))!
        .parentElement!.querySelector("path")!
        .getAttribute("visibility");
    const canvas = screen.getByRole("group", {
      name: "Service area map",
    }).parentElement!;
    const touch = (type: "pointerDown" | "pointerMove" | "pointerUp", id: number, x: number) =>
      fireEvent[type](canvas, { pointerId: id, pointerType: "touch", clientX: x, clientY: 400 });
    const nextFrame = async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      flush();
    };
    fireEvent.click(screen.getByRole("button", { name: "Active Transit" }));
    flush();

    touch("pointerDown", 1, 600);
    touch("pointerUp", 1, 600);
    flush();
    expect(haloVisibility("Experimental Transit")).toBe("visible");

    touch("pointerDown", 1, 600);
    touch("pointerMove", 1, 660);
    await nextFrame();
    expect(haloVisibility("Experimental Transit")).toBe("hidden");
    expect(haloVisibility("Active Transit")).toBe("visible");

    touch("pointerDown", 2, 760);
    flush();
    expect(haloVisibility("Experimental Transit")).toBe("hidden");

    touch("pointerUp", 2, 760);
    touch("pointerUp", 1, 660);
    flush();
    expect(haloVisibility("Experimental Transit")).toBe("visible");
  });

  it("lets keyboard users select an agency and read its details", () => {
    render(() => (
      <NetworkCoverage
        countries={countries}
        providers={providers}
        currentAgencyId="active"
        onClose={() => {}}
      />
    ));
    const marker = screen.getByRole("button", { name: "Experimental Transit" });
    fireEvent.keyDown(marker, { key: "Enter" });
    flush();
    expect(marker.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("Experimental Transit", { selector: "span" })).toBeTruthy();
  });

  it("updates country counts on pan while retaining the network layer", async () => {
    const networks = [
      browserAgency({
        id: "local",
        jurisdiction: { country: "ca" },
        bounds: [{ minLat: 43.7, maxLat: 43.9, minLon: -79.5, maxLon: -79.3 }],
      }),
      browserAgency({
        id: "national",
        name: "National Network",
        scope: "national",
        jurisdiction: { country: "us" },
        bounds: [{ minLat: 40.7, maxLat: 40.8, minLon: -74.1, maxLon: -74 }],
      }),
      browserAgency({
        id: "second-national",
        name: "Second National Network",
        scope: "national",
        jurisdiction: { country: "us" },
        bounds: [{ minLat: 40.7, maxLat: 40.8, minLon: -74.1, maxLon: -74 }],
      }),
      browserAgency({
        id: "international",
        name: "International Network",
        scope: "international",
        jurisdiction: { country: "ca" },
        bounds: [
          { minLat: 43.6, maxLat: 43.8, minLon: -79.5, maxLon: -79.3 },
          { minLat: 40.7, maxLat: 40.8, minLon: -74.1, maxLon: -74 },
        ],
      }),
    ];
    const { container } = render(() => (
      <NetworkCoverage
        countries={countries}
        providers={networks}
        currentAgencyId="active"
        onClose={() => {}}
      />
    ));
    const header = within(container.querySelector("header")!);
    await waitFor(() => expect(header.getByText("Canada")).toBeTruthy());
    expect(header.getByText("Regional").previousElementSibling?.textContent).toBe("1");
    expect(header.queryByText("National")).toBeNull();
    const svg = screen.getByRole("group", {
      name: "Service area map",
    });
    const canvas = svg.parentElement!;
    const projection = createProjection(
      buildCoverageView(buildCoverageAgencies(networks, "active", countries)).bounds,
      1200,
      800,
      18,
    );
    const panTo = async (lon: number, lat: number) => {
      const transform = svg.querySelector("g[transform]")!.getAttribute("transform")!;
      const values = transform.match(/-?[\d.]+/g)!.map(Number);
      const point = projection.project(lon, lat);
      const dx = 600 - (point.x * values[2] + values[0]);
      const dy = 400 - (point.y * values[2] + values[1]);
      fireEvent.pointerDown(canvas, {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: 600,
        clientY: 400,
      });
      fireEvent.pointerMove(canvas, {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 600 + dx,
        clientY: 400 + dy,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      fireEvent.pointerUp(canvas, {
        pointerId: 1,
        pointerType: "mouse",
        clientX: 600 + dx,
        clientY: 400 + dy,
      });
      flush();
    };
    await panTo(-74.05, 40.75);
    expect(header.getByText("United States")).toBeTruthy();
    expect(header.getByText("National").previousElementSibling?.textContent).toBe("2");
    expect(header.getByText("International").previousElementSibling?.textContent).toBe("1");
    expect(header.getByText("National")).toBeTruthy();
    expect(header.queryByText("Regional")).toBeNull();
    expect(header.getByText("International")).toBeTruthy();
    expect(screen.getByRole("button", { name: "National Network" })).toBeTruthy();
    await panTo(-99, 19);
    expect(header.getByText("-")).toBeTruthy();
    expect(header.queryByText("National")).toBeNull();
    expect(header.queryByText("International")).toBeNull();
    await panTo(-79.4, 43.7);
    expect(header.getByText("Regional")).toBeTruthy();
  });
});
