import { afterEach, describe, expect, it, vi } from "vitest";
import { agencyCatalog } from "~/agencies/agencyCatalog";
import { markBrowserManifest, trimBrowserManifest } from "~/agencies/browserManifest";
import {
  allProviders as browserProviders,
  projectAgencyCatalogEntry,
} from "~/agencies/browserRegistry";
import {
  dangerouslyRegisterProvider,
  dangerouslyResetProviders,
  allProviders,
} from "~/agencies/registry";
import { makeTestManifest, makeTestProvider, makeTestSchematic } from "../helpers/agency-fixtures";

describe("agency registry adapters", () => {
  it("keeps catalog order and dynamically registered providers aligned", () => {
    const catalogIds = agencyCatalog.map(({ manifest }) => manifest.id);
    expect(allProviders().map(({ manifest }) => manifest.id)).toEqual(catalogIds);
    expect(browserProviders().map(({ manifest }) => manifest.id)).toEqual(catalogIds);

    const dynamic = makeTestProvider({ id: "registry-smoke" });

    dangerouslyRegisterProvider(dynamic);
    expect(allProviders().at(-1)?.manifest.id).toBe("registry-smoke");
    expect(browserProviders().map(({ manifest }) => manifest.id)).toEqual(catalogIds);

    dangerouslyResetProviders();
    expect(allProviders().map(({ manifest }) => manifest.id)).toEqual(catalogIds);
    expect(browserProviders().map(({ manifest }) => manifest.id)).toEqual(catalogIds);
  });

  it("decodes each catalog file once per isolate", () => {
    const [definition] = agencyCatalog;
    expect(definition?.manifest).toBe(definition?.manifest);
    expect(definition?.schematic).toBe(definition?.schematic);
  });

  it("projects build-time trimmed manifests to the same browser agencies", () => {
    for (const entry of agencyCatalog) {
      const trimmed = markBrowserManifest(trimBrowserManifest(entry.manifest));
      expect(projectAgencyCatalogEntry({ ...entry, manifest: trimmed })).toEqual(
        projectAgencyCatalogEntry(entry),
      );
    }
  });
});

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
