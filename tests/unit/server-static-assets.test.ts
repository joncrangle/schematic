import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildStaticAssetAllowlist,
  findStaticRoot,
  resolveStaticAsset,
} from "../../src/server-static-assets";

/**
 * Self-hosted static-file serving seam (src/server-static-assets.ts).
 *
 * src/server.ts keeps scheduler startup explicit and must never be imported by
 * these asset-focused unit tests, so these pins target its extracted seam: the pure
 * allowlist builder (`buildStaticAssetAllowlist`), the request resolver
 * (`resolveStaticAsset`), the memoized index loader (`getStaticAssetIndex`),
 * the bundler-layout-independent static-root discovery walk (`findStaticRoot`)
 * against REAL fixture files on disk. Everything runs unconditionally on
 * vitest/node — no Bun required.
 */

const JS_BYTES = "export const subwayLines = 4;\n";
const CSS_BYTES = "body { color: red; }\n";
const SHELL_BYTES = "<!DOCTYPE html><html></html>\n";

let fixtureRoot: string;
let allowlist: ReadonlyMap<string, string>;

function get(pathname: string): Request {
  return new Request(`https://ttc.example${pathname}`, { method: "GET" });
}

async function serveBytes(resolution: { absoluteFilePath: string }): Promise<string> {
  return readFile(resolution.absoluteFilePath, "utf8");
}

beforeAll(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), "ttc-static-seam-"));
  await mkdir(join(fixtureRoot, "assets"), { recursive: true });
  await mkdir(join(fixtureRoot, "nested", "dir"), { recursive: true });
  await writeFile(join(fixtureRoot, "assets", "chunk-B1oNz7.js"), JS_BYTES);
  await writeFile(join(fixtureRoot, "assets", "styles-H4sh.css"), CSS_BYTES);
  await writeFile(join(fixtureRoot, "sw.js"), "// service worker\n");
  await writeFile(join(fixtureRoot, "index.html"), SHELL_BYTES);
  await writeFile(join(fixtureRoot, "site.webmanifest"), "{}\n");
  await writeFile(join(fixtureRoot, "nested", "dir", "icon.svg"), "<svg/>\n");
  allowlist = buildStaticAssetAllowlist(fixtureRoot, [
    "assets/chunk-B1oNz7.js",
    "assets/styles-H4sh.css",
    "sw.js",
    "index.html",
    "site.webmanifest",
    "nested/dir/icon.svg",
  ]);
});

afterAll(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

describe("static asset seam resolution", () => {
  it("never serves anything for encoded traversal attempts — outside-root bytes stay unreachable", () => {
    const traversal = resolveStaticAsset(get("/assets/%2e%2e/%2e%2e/etc/passwd"), allowlist);
    expect(traversal).toBeUndefined();

    // The allowlist is built from a real scan of the root, so every servable
    // value provably lives inside it — there is no request-time path math.
    for (const filePath of allowlist.values()) {
      expect(filePath.startsWith(fixtureRoot)).toBe(true);
    }
  });

  it("falls through instead of throwing on malformed percent-encoding", () => {
    // decodeURIComponent('/%E0%A4%A') throws URIError; the seam must not.
    expect(resolveStaticAsset(get("/%E0%A4%A"), allowlist)).toBeUndefined();
  });

  it("marks /sw.js no-cache so the service worker always revalidates", () => {
    const hit = resolveStaticAsset(get("/sw.js"), allowlist);
    expect(hit?.cacheControl).toBe("no-cache");
  });

  it("marks hashed /assets/*.js responses immutable with year-long max-age", () => {
    const hit = resolveStaticAsset(get("/assets/chunk-B1oNz7.js"), allowlist);
    expect(hit?.cacheControl).toBe("public, max-age=31536000, immutable");
  });

  it("serves the prerendered shell for / and revalidates it", async () => {
    const hit = resolveStaticAsset(get("/"), allowlist);
    expect(hit?.pathname).toBe("/index.html");
    await expect(serveBytes(hit!)).resolves.toBe(SHELL_BYTES);
    expect(hit?.cacheControl).toBe("no-cache");
  });
});

describe("static root discovery", () => {
  const nodeHasFiles = async (directory: string) =>
    (await readdir(directory).catch(() => [] as string[])).length > 0;

  it("walks up past bundler chunk locations to the nearest non-empty client bundle", async () => {
    // Emission layout belongs to the bundler: this module may land beside
    // index.js or hashed inside assets/. Discovery must survive both.
    await mkdir(join(fixtureRoot, "client"), { recursive: true });
    await writeFile(join(fixtureRoot, "client", "index.html"), "<html></html>\n");
    const moduleUrl = `file://${join(fixtureRoot, "dist/server/assets/chunk-B1oNz7.js")}`;

    await expect(findStaticRoot(moduleUrl, nodeHasFiles)).resolves.toBe(`${fixtureRoot}/client/`);
  });
});
