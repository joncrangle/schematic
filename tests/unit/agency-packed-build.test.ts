import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { agencySchematicsPlugin } from "../../scripts/lib/agency-schematics-vite-plugin";
import { agencyHeader, PackedJson, unpackJson } from "~/agencies/packedJson";
import { makeTestManifest } from "../helpers/agency-fixtures";

const dir = mkdtempSync(join(tmpdir(), "packed-agency-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs one catalog import through the plugin as a build of `environment` would. */
async function buildImport(file: string, environment: string): Promise<string | undefined> {
  type Hook = (this: unknown, ...args: string[]) => string | undefined;
  const plugin = agencySchematicsPlugin();
  (plugin.configResolved as (config: unknown) => void)({ command: "build" });
  const context = { environment: { name: environment }, addWatchFile: () => {} };
  const catalog = join(process.cwd(), "src/agencies/agencyCatalog.ts");
  const id = (plugin.resolveId as unknown as Hook).call(context, file, catalog);
  return id && (plugin.load as unknown as Hook).call(context, id);
}

it("packs a server build's manifest without changing what the catalog decodes", async () => {
  const manifest = makeTestManifest({ id: "accented", name: "Réseau \"A\" \\ 'B' \u2028" });
  const path = join(dir, "manifest.json");
  writeFileSync(path, JSON.stringify(manifest, null, 2));

  const code = (await buildImport(path, "worker"))!;
  const packed = new Function(
    "PackedJson",
    code.replace(/^import .*$/m, "").replace("export default", "return"),
  )(PackedJson);

  expect(unpackJson(packed)).toEqual(manifest);
  expect(agencyHeader(packed)).toEqual({ id: "accented", status: manifest.status });
  expect(await buildImport(path, "client")).not.toContain("PackedJson");
});

it("fails a server build that would pack a malformed agency", async () => {
  const path = join(dir, "manifest.json");
  writeFileSync(path, JSON.stringify(makeTestManifest({ timezone: "America/Halifxx" })));

  await expect(buildImport(path, "worker")).rejects.toThrow(/timezone/);
});
