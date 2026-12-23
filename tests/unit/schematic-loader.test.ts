import { describe, expect, it } from "vitest";
import * as Schema from "effect/Schema";
import { agencySchematicLoaders } from "virtual:agency-schematics";
import { agencyCatalog } from "~/agencies/agencyCatalog";
import { SchematicSchema } from "~/agencies/types";
import { loadSchematic, peekSchematic } from "~/services/schematic/SchematicLoader";

const mapped = agencyCatalog.filter((entry) => entry.schematic);

describe("loadSchematic", () => {
  it("lazy chunks decode to the catalog's schematic for every agency", async () => {
    for (const entry of mapped) {
      const raw = await agencySchematicLoaders[entry.manifest.id]!();
      expect(Schema.decodeUnknownSync(SchematicSchema)(raw)).toEqual(entry.schematic);
    }
  });

  it("resolves undefined for an agency without a schematic", async () => {
    expect(await loadSchematic("no-such-agency")).toBeUndefined();
    expect(peekSchematic("no-such-agency")).toBeUndefined();
  });
});
