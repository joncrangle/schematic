import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createAlertIdentityPublisher } from "../../scripts/lib/alert-identity-publication";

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
});
