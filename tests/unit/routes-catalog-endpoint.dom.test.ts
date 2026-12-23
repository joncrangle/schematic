vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});
// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRoutesCatalogGet } from "~/services/RoutesCatalogEndpoint";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/routes-catalog/:agencyId", () => {
  it("unknown agency IDs return 404 and never fall back to the active provider", async () => {
    const response = await handleRoutesCatalogGet("no-such-agency");

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/Unknown agency/);
  });

  it.each(["", "   ", undefined, 42])(
    "malformed agency ID %p returns 400 no-store",
    async (bad) => {
      const response = await handleRoutesCatalogGet(bad);
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  it("store failures return 503 no-store so errors are never cached", async () => {
    const response = await handleRoutesCatalogGet("sample", async () => {
      throw new Error("d1 down");
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/d1 down/);
  });
});
