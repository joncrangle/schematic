// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@solidjs/testing-library";
import { useSeededRouteNames } from "~/hooks/useSeededRouteNames";
import { queryClient } from "~/lib/queryClient";
import type { AgencyAlert } from "~/agencies/types";
import { makeAgencyAlert } from "../helpers/fixtures";

const catalog = async () =>
  Response.json([{ id: "55501", shortName: "12", longName: "Harbour", routeType: "bus" }]);

function mount(alerts: readonly AgencyAlert[], respond: () => Promise<Response> = catalog) {
  const transport = vi.fn(respond);
  vi.stubGlobal("fetch", transport);
  let names!: ReturnType<typeof useSeededRouteNames>;
  render(() => {
    names = useSeededRouteNames(
      () => "sample",
      () => alerts,
    );
    return null;
  });
  return { transport, name: () => names()("55501") };
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("useSeededRouteNames", () => {
  it("names a route-only notice from the seeded catalog", async () => {
    const hook = mount([makeAgencyAlert({ affectedRouteIds: ["55501"] })]);

    await waitFor(() => expect(hook.name()).toBe("12"));
  });

  it("offers no name when the catalog read fails", async () => {
    queryClient.setQueryDefaults(["routes-catalog"], { retryDelay: 0 });
    const hook = mount(
      [makeAgencyAlert({ affectedRouteIds: ["55501"] })],
      async () => new Response(null, { status: 500 }),
    );

    await waitFor(() =>
      expect(queryClient.getQueryState(["routes-catalog", "sample"])?.status).toBe("error"),
    );

    expect(hook.name()).toBeUndefined();
  });

  it("requests no catalog when no notice needs a route name", async () => {
    const hook = mount([makeAgencyAlert()]);
    await Promise.resolve();

    expect(hook.transport).not.toHaveBeenCalled();
  });
});
