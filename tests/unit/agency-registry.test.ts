import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestManifest, makeTestSchematic } from "../helpers/agency-fixtures";

describe("first registry read", () => {
  afterEach(() => {
    vi.doUnmock("~/agencies/agencyCatalog");
    vi.resetModules();
  });

  it("throws for a malformed agency on every read until the agency is fixed", async () => {
    let manifest = makeTestManifest({ id: "broken", timezone: "Not/AZone" });
    vi.resetModules();
    vi.doMock("~/agencies/agencyCatalog", () => ({
      agencyCatalog: [
        {
          get manifest() {
            return manifest;
          },
          schematic: makeTestSchematic(),
        },
      ],
    }));
    const { allProviders: freshProviders } = await import("~/agencies/registry");

    expect(() => freshProviders()).toThrow();
    expect(() => freshProviders()).toThrow();

    manifest = makeTestManifest({ id: "broken", timezone: "America/Toronto" });
    expect(freshProviders().map(({ manifest: { id } }) => id)).toEqual(["broken"]);
    expect(freshProviders()).toBe(freshProviders());
  });
});
