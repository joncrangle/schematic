import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerImport, type Plugin } from "vite";
import { deriveAgencyLight } from "../../src/agencies/lightIndex.ts";
import { jsoncPlugin, stripJsonComments } from "./jsonc-vite-plugin.ts";
import { trimBrowserManifest } from "../../src/agencies/browserManifest.ts";
import { agencyHeader } from "../../src/agencies/packedJson.ts";

const VIRTUAL_ID = "virtual:agency-schematics";
const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_ID}`;
const POINTS_ID = "virtual:agency-station-points";
const RESOLVED_POINTS_ID = `\0${POINTS_ID}`;
const OMITTED_ID = "\0agency-schematic-omitted";
const BROWSER_MANIFEST_PREFIX = "\0agency-browser-manifest:";
// Keeps Vite's JSON plugin, which matches ids ending in `.json`, off the module.
const MODULE_SUFFIX = ".js";
const PACKED_PREFIX = "\0agency-packed-json:";
const AGENCIES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/agencies");
const CATALOG_PATH = join(AGENCIES_DIR, "agencyCatalog.ts");
const BROWSER_MANIFEST_MODULE = join(AGENCIES_DIR, "browserManifest.ts");
const PACKED_JSON_MODULE = join(AGENCIES_DIR, "packedJson.ts");
const FILE_CHECK_MODULE = join(AGENCIES_DIR, "validateAgencyFiles.ts");
const BROWSER_REGISTRY_PATH = join(AGENCIES_DIR, "browserRegistry.ts");

interface AgencyFiles {
  readonly id: string;
  readonly manifestPath: string;
  readonly schematicPath: string;
}

function findAgencyFiles(dir: string, found: AgencyFiles[] = []): AgencyFiles[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (!statSync(path).isDirectory()) continue;
    const manifestPath = join(path, "manifest.json");
    const schematicPath = join(path, "schematic.json");
    if (existsSync(manifestPath) && existsSync(schematicPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { id: string };
      found.push({ id: manifest.id, manifestPath, schematicPath });
    }
    findAgencyFiles(path, found);
  }
  return found;
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/**
 * This file is bundled into the Vite config, where the app's path aliases don't
 * resolve, so the app's own checks load through Vite.
 */
async function loadFileCheck() {
  const { module } = await runnerImport<typeof import("../../src/agencies/validateAgencyFiles.ts")>(
    FILE_CHECK_MODULE,
    {
      configFile: false,
      logLevel: "error",
      resolve: { tsconfigPaths: true },
      plugins: [jsoncPlugin()],
    },
  );
  return module.validateAgencyFiles;
}

/** Every station an interchange hub names, as `agencyId station id` pairs. */
function interchangeStations(dir = AGENCIES_DIR, found = new Set<string>()): Set<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) interchangeStations(path, found);
    else if (name === "interchanges.jsonc") {
      const hubs = JSON.parse(stripJsonComments(readFileSync(path, "utf8"))) as {
        endpoints: { agencyId: string; stationId?: string }[];
      }[];
      for (const { endpoints } of hubs)
        for (const { agencyId, stationId } of endpoints)
          if (stationId) found.add(`${agencyId} ${stationId}`);
    }
  }
  return found;
}

/**
 * Splits agency data for the browser. `virtual:agency-schematics` exports a
 * light index derived from every `schematic.json` plus a lazy loader per
 * agency, and the client environment drops the catalog's eager schematic
 * imports so the heavy geometry only loads on demand. The client environment
 * also trims each catalog manifest to the fields the browser registry reads
 * (`trimBrowserManifest`), so feed and alert configuration never ships to the
 * browser. Server and worker builds validate every agency, then pack its files
 * as JSON text the catalog parses on first read (`PackedJson`).
 */
export interface AgencySchematicsPluginOptions {
  /**
   * Trim client manifests and reject client catalog imports outside the
   * browser registry. Test configs disable it: their DOM project runs in the
   * client environment but deliberately loads server modules.
   */
  readonly trimClientManifests?: boolean;
}

export function agencySchematicsPlugin({
  trimClientManifests = true,
}: AgencySchematicsPluginOptions = {}): Plugin {
  let isBuild = false;
  let fileCheck: ReturnType<typeof loadFileCheck> | undefined;
  return {
    name: "schematic:agency-schematics",
    enforce: "pre",
    configResolved(config) {
      isBuild = config.command === "build";
    },
    resolveId(source, importer) {
      if (source === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;
      if (source === POINTS_ID) return RESOLVED_POINTS_ID;
      if (!importer) return undefined;
      const importerPath = importer.split("?")[0];
      if (this.environment?.name !== "client") {
        const isAgencyFile = /\/(?:manifest|schematic)\.json$/.test(source);
        return isBuild && isAgencyFile && importerPath === CATALOG_PATH
          ? `${PACKED_PREFIX}${resolve(dirname(importerPath), source)}${MODULE_SUFFIX}`
          : undefined;
      }
      if (importerPath === CATALOG_PATH) {
        if (source.endsWith("/schematic.json")) return OMITTED_ID;
        if (trimClientManifests && source.endsWith("/manifest.json")) {
          return `${BROWSER_MANIFEST_PREFIX}${resolve(dirname(importerPath), source)}${MODULE_SUFFIX}`;
        }
      }
      // Trimmed manifests only satisfy the browser registry's projection.
      if (
        trimClientManifests &&
        /(^|\/)agencyCatalog(\.ts)?$/.test(source) &&
        importerPath !== BROWSER_REGISTRY_PATH
      ) {
        this.error(
          `${importerPath} imports agencyCatalog in the client build; read agencies through browserRegistry instead.`,
        );
      }
      return undefined;
    },
    async load(id) {
      if (id === OMITTED_ID) return "export default undefined;";
      if (id.startsWith(BROWSER_MANIFEST_PREFIX)) {
        const manifestPath = id.slice(BROWSER_MANIFEST_PREFIX.length, -MODULE_SUFFIX.length);
        this.addWatchFile(manifestPath);
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        // Only the development location drawer reads the presets.
        if (isBuild) delete manifest.cityPresets;
        const trimmed = trimBrowserManifest(manifest);
        return [
          `import { markBrowserManifest } from ${JSON.stringify(BROWSER_MANIFEST_MODULE)};`,
          `export default markBrowserManifest(${JSON.stringify(trimmed)});`,
        ].join("\n");
      }
      if (id.startsWith(PACKED_PREFIX)) {
        const path = id.slice(PACKED_PREFIX.length, -MODULE_SUFFIX.length);
        this.addWatchFile(path);
        const manifestPath = join(dirname(path), "manifest.json");
        const schematicPath = join(dirname(path), "schematic.json");
        const validate = await (fileCheck ??= loadFileCheck());
        const files = validate(
          readJson(manifestPath),
          existsSync(schematicPath) ? readJson(schematicPath) : undefined,
        );
        const isManifest = path === manifestPath;
        const value = isManifest ? files.manifest : files.schematic;
        const args = [JSON.stringify(JSON.stringify(value))];
        if (isManifest) args.push(JSON.stringify(agencyHeader(files.manifest)));
        return [
          `import { PackedJson } from ${JSON.stringify(PACKED_JSON_MODULE)};`,
          `export default new PackedJson(${args.join(", ")});`,
        ].join("\n");
      }
      if (id === RESOLVED_POINTS_ID) {
        const points: Record<string, unknown> = {};
        for (const agency of findAgencyFiles(AGENCIES_DIR)) {
          this.addWatchFile(agency.schematicPath);
          points[agency.id] = deriveAgencyLight(
            JSON.parse(readFileSync(agency.schematicPath, "utf8")),
          ).stationPoints;
        }
        return `export const agencyStationPoints = ${JSON.stringify(points)};`;
      }
      if (id !== RESOLVED_VIRTUAL_ID) return undefined;
      const linked = trimClientManifests ? interchangeStations() : undefined;
      const agencies = findAgencyFiles(AGENCIES_DIR).sort((a, b) => a.id.localeCompare(b.id));
      const light: Record<string, unknown> = {};
      const loaders: string[] = [];
      for (const agency of agencies) {
        this.addWatchFile(agency.schematicPath);
        this.addWatchFile(agency.manifestPath);
        const { stationPoints: _points, ...slice } = deriveAgencyLight(
          JSON.parse(readFileSync(agency.schematicPath, "utf8")),
        );
        light[agency.id] = {
          ...slice,
          stationIds: slice.stationIds.filter((id) => !linked || linked.has(`${agency.id} ${id}`)),
        };
        loaders.push(
          `  ${JSON.stringify(agency.id)}: () => import(${JSON.stringify(agency.schematicPath)}).then((m) => m.default),`,
        );
      }
      return [
        `export const agencyLightIndex = ${JSON.stringify(light)};`,
        `export const agencySchematicLoaders = {\n${loaders.join("\n")}\n};`,
      ].join("\n");
    },
  };
}
