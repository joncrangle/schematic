import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createAlertIdentityPublisher } from "../../scripts/lib/alert-identity-publication";

it.each(["removed", "ineligible"])(
  "prunes catalog entries and files when an agency becomes %s",
  (change) => {
    const root = mkdtempSync(join(tmpdir(), "alert-identities-"));
    try {
      const needs = new Map([
        ["sample", { scope: true, trips: false }],
        ["retained", { scope: true, trips: false }],
      ]);
      const publicDir = join(root, "public");
      const publisher = createAlertIdentityPublisher({
        catalogFile: join(root, "catalog.json"),
        publicDir,
        needsForAgency: (id) => needs.get(id),
      });
      const topology = { routes: [{ id: "A", short_name: "A" }], stops: [] };
      publisher.generate("sample", topology, "source");
      publisher.generate("retained", topology, "source");
      const before = publisher.readCatalog().agencies.retained;
      if (change === "removed") needs.delete("sample");
      else needs.set("sample", { scope: false, trips: false });
      publisher.generate(change === "removed" ? "retained" : "sample", topology, "source");
      const catalog = publisher.readCatalog();
      expect(catalog.agencies.sample).toBeUndefined();
      expect(catalog.agencies.retained).toEqual(before);
      expect(readdirSync(join(publicDir, "generated/alert-identities/sample"))).toEqual([]);
      expect(readdirSync(join(publicDir, "generated/alert-identities/retained"))).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

describe("source hash of published alert identities", () => {
  const publisherIn = (root: string) =>
    createAlertIdentityPublisher({
      catalogFile: join(root, "catalog.json"),
      publicDir: join(root, "public"),
      needsForAgency: (id) => (id === "sample" ? { scope: true, trips: false } : undefined),
    });
  const withPublisher = (run: (publisher: ReturnType<typeof publisherIn>) => void) => {
    const root = mkdtempSync(join(tmpdir(), "alert-identities-"));
    try {
      run(publisherIn(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("keeps the published hash when a repackaged feed yields the same identities", () =>
    withPublisher((publisher) => {
      const topology = { routes: [{ id: "A", short_name: "A" }], stops: [] };
      publisher.generate("sample", topology, "first-download");
      const before = publisher.readCatalog();
      publisher.generate("sample", topology, "second-download");
      expect(publisher.readCatalog()).toEqual(before);
      expect(before.agencies.sample.sourceHash).toBe("first-download");
    }));

  it("takes the new hash when the identities change", () =>
    withPublisher((publisher) => {
      publisher.generate("sample", { routes: [{ id: "A", short_name: "A" }], stops: [] }, "old");
      const before = publisher.readCatalog().agencies.sample;
      publisher.generate("sample", { routes: [{ id: "B", short_name: "B" }], stops: [] }, "new");
      const after = publisher.readCatalog().agencies.sample;
      expect(after.sourceHash).toBe("new");
      expect(after.generation).not.toBe(before.generation);
    }));
});
