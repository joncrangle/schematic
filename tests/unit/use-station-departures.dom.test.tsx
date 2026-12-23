// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, Loading } from "solid-js";
import type { UiLocale } from "~/domain/locale";
import { queryClient } from "~/lib/queryClient";
import {
  prefetchStationDepartures,
  resolveStationEndpoints,
  useStationDepartures,
} from "~/hooks/useStationDepartures";
import type { InterchangeDataset } from "~/domain/map/Interchange";

const hubs = [
  {
    id: "go-ttc-kennedy",
    endpoints: [
      { agencyId: "go", stationName: "Kennedy", stationId: "kennedy" },
      { agencyId: "ttc", stationName: "Kennedy", stationId: "kennedy" },
    ],
  },
  {
    id: "go-ttc-mainstreet",
    endpoints: [
      { agencyId: "go", stationName: "Danforth", stationId: "danforth" },
      { agencyId: "ttc", stationName: "Main Street", stationId: "main-street" },
    ],
  },
] as unknown as InterchangeDataset;

const groupPayload = [
  {
    lineIds: ["LW"],
    arrivals: [{ directionId: 0, label: "Eastbound", times: [1_700_000_300_000] }],
  },
];

function stubFetch(payload: unknown = groupPayload) {
  return vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => payload }) as Response),
  );
}

// The departures query loads its client on demand. Warm it once so the first
// case that fetches is not timed against a cold module graph under CPU load
// (#678).
beforeAll(async () => {
  await import("~/services/StationsClient");
}, 30_000);

beforeEach(() => {
  queryClient.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  queryClient.clear();
});

describe("resolveStationEndpoints", () => {
  it("returns the selected pair first, then hub siblings with their own pairs", () => {
    expect(resolveStationEndpoints("ttc", "kennedy", hubs, () => true)).toEqual([
      { agencyId: "ttc", stationId: "kennedy", stationName: "Kennedy" },
      { agencyId: "go", stationId: "kennedy", stationName: "Kennedy" },
    ]);
  });

  it("returns just the selected pair when no hub contains it", () => {
    expect(resolveStationEndpoints("ttc", "union", hubs, () => true)).toEqual([
      { agencyId: "ttc", stationId: "union" },
    ]);
  });

  it("skips hub siblings whose agency has no departures source", () => {
    // Finch links a bus-only agency with no stations source. Subscribing for
    // it can only fail, and the failure would paint an honest empty as a
    // feed outage, so the sibling is dropped silently.
    const dataset = [
      {
        id: "go-ttc-yrt-finch",
        endpoints: [
          { agencyId: "go", stationName: "Finch" },
          { agencyId: "ttc", stationName: "Finch", stationId: "finch" },
          { agencyId: "yrt", stationName: "Finch", stationId: "finch" },
        ],
      },
    ] as unknown as InterchangeDataset;
    const hasSource = (agencyId: string) => agencyId !== "yrt";

    expect(resolveStationEndpoints("ttc", "finch", dataset, hasSource)).toEqual([
      { agencyId: "ttc", stationId: "finch", stationName: "Finch" },
    ]);
  });
});

describe("useStationDepartures gating", () => {
  it("does not display the previous locale's board while its replacement is pending", async () => {
    let resolveFrench!: (response: Response) => void;
    const pendingFrench = new Promise<Response>((resolve) => {
      resolveFrench = resolve;
    });
    const fetch = vi.fn((input: RequestInfo | URL) =>
      String(input).includes("locale=fr-CA")
        ? pendingFrench
        : Promise.resolve(Response.json(groupPayload)),
    );
    vi.stubGlobal("fetch", fetch);
    await prefetchStationDepartures("sample", "central", "en-CA");
    render(() => {
      const [locale, setLocale] = createSignal<UiLocale>("en-CA");
      const query = useStationDepartures(
        () => ({ agencyId: "sample", stationId: "central" }),
        () => true,
        locale,
      );
      return (
        <>
          <button onClick={() => setLocale("fr-CA")}>Switch language</button>
          <Loading fallback={<span>Loading board</span>}>
            <span>{query.data?.[0]?.arrivals[0]?.label}</span>
          </Loading>
        </>
      );
    });
    expect(await screen.findByText("Eastbound")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch language" }));
    await waitFor(() =>
      expect(fetch.mock.calls.some(([input]) => String(input).includes("locale=fr-CA"))).toBe(true),
    );
    expect(screen.queryByText("Eastbound")).toBeNull();
    resolveFrench(
      Response.json([
        { ...groupPayload[0], arrivals: [{ ...groupPayload[0].arrivals[0], label: "Vers l’est" }] },
      ]),
    );
    expect(await screen.findByText("Vers l’est")).toBeTruthy();
  });

  it("subscribes while open and serves the prefetched snapshot first", async () => {
    stubFetch();
    await prefetchStationDepartures("ttc", "kennedy");

    let data: unknown;
    const { unmount } = render(() => {
      const query = useStationDepartures(
        () => ({ agencyId: "ttc", stationId: "kennedy" }),
        () => true,
      );
      data = query.data;
      return <div />;
    });

    expect(data).toEqual(groupPayload);
    unmount();
  });
});
