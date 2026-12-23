import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { TopologyError } from "~/domain/surface/topologySource";
import { createD1TopologySource } from "~/infrastructure/storage/surfaceStore/topology";
import type { D1DatabaseBinding } from "~/infrastructure/storage/RuntimeBindings";
import { GTFS_MAX_ARCHIVE_BYTES } from "~/infrastructure/gtfs/archive";
import { createMemoryD1 } from "../helpers/memoryD1";

describe("TopologySource (Core seam, D1)", () => {
  it("D1TopologySource propagates DB failure as TopologyError with agencyId (honest channel)", async () => {
    const failingD1 = {
      prepare: () => {
        throw new Error("DB down");
      },
      exec: async () => {},
      batch: async () => {},
    } as unknown as D1DatabaseBinding;
    const src = createD1TopologySource({
      d1: failingD1,
      agencyId: "go",
      fallbackBounds: { minLat: 43.6, maxLat: 43.8, minLon: -79.5, maxLon: -79.3 },
    });
    let caught: unknown;
    try {
      await Effect.runPromise(src.fetchTopology());
    } catch (e) {
      caught = e;
    }
    expect((caught as TopologyError)._tag).toBe("TopologyError");
    expect((caught as TopologyError).agencyId).toBe("go");
  });

  it("reports an empty seed-managed database as needs-seed without fetching or writing", async () => {
    const exec = vi.fn(),
      batch = vi.fn(),
      fetch = vi.fn();
    const statement = {
      bind: () => statement,
      all: async () => ({ success: true, results: [] }),
      first: async () => null,
    };
    const d1 = { prepare: () => statement, exec, batch } as unknown as D1DatabaseBinding;
    const src = createD1TopologySource({ d1, agencyId: "go", source: "seed", fetch });

    expect(await Effect.runPromise(src.shouldRefreshTopology())).toBe(true);
    await expect(Effect.runPromise(src.syncTopology())).resolves.toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("bounds the runtime archive download before any storage mutation", async () => {
    const pull = vi.fn((controller) => controller.close());
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    const batch = vi.fn();
    const statement = {
      bind: () => statement,
      all: async () => ({ success: true, results: [{ name: "routes" }] }),
      first: async () => ({ id: "r" }),
    };
    const d1 = { prepare: () => statement, batch } as unknown as D1DatabaseBinding;
    const source = createD1TopologySource({
      d1,
      agencyId: "sample",
      source: "seed",
      seedConfig: {
        id: "sample",
        routeTypes: new Set([3]),
        routeIdField: "id",
        defaultColor: "#123456",
        defaultTextColor: "#FFFFFF",
        feeds: [{ url: "https://example.test/gtfs.zip" }],
      },
      fetch: async () =>
        new Response(body, { headers: { "content-length": String(GTFS_MAX_ARCHIVE_BYTES + 1) } }),
    });
    await expect(Effect.runPromise(source.syncTopology())).rejects.toThrow(/archive.*limit/i);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(batch).not.toHaveBeenCalled();
  });

  it("refreshes a NextBus agency from the vendor under its own tag", async () => {
    const d1 = await createMemoryD1();
    const fetch = vi.fn(async (_url: RequestInfo | URL) => new Response(null, { status: 503 }));
    const source = createD1TopologySource({
      d1,
      agencyId: "sample",
      nextbusSlug: "smp",
      fetch,
      fallbackBounds: { minLat: 43, maxLat: 44, minLon: -80, maxLon: -79 },
    });

    await Effect.runPromiseExit(source.syncTopology());

    expect(String(fetch.mock.calls[0]?.[0])).toContain("a=smp&");
  });
});
